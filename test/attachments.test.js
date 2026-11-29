const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');

const repo = path.resolve(__dirname, '..');
const markdown = Buffer.from('\ufeff# 附件\r\n原始字节 ☕\r\n');
const limit = 32 * 1024 * 1024;
const fixtureToken = 'isolated-test-token';

function start(t, root, entry, workspace = path.join(root, 'workspace')) {
  const env = {
    ...process.env,
    AGENTLOOP_CONFIG_PATH: path.join(root, 'config.json'),
    AGENTLOOP_WORKSPACE_PATH: workspace,
  };
  const child = spawn(process.execPath, ['--require', './attachment-runtime.cjs', entry], { cwd: root, env });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
  });
  return child;
}

function attachment(route = 'markdown', extra = {}) {
  return {
    file_id: 'file_fixture',
    download_url: `https://files.oaiusercontent.com/${route}?signature=fixture-secret`,
    ...extra,
  };
}

function callReceive(rpc, file) {
  return rpc('tools/call', { name: 'receive_attachment', arguments: { file } });
}

async function inspectTools(rpc) {
  const { tools } = await rpc('tools/list');
  const matches = tools.filter(({ name }) => name === 'receive_attachment');
  assert.equal(matches.length, 1);
  const [tool] = matches;
  assert.deepEqual(tool._meta, { 'openai/fileParams': ['file'] });
  const { properties, required } = tool.inputSchema.properties.file;
  assert.deepEqual(Object.keys(properties).sort(), ['download_url', 'file_id', 'file_name', 'mime_type']);
  assert.deepEqual(required, ['download_url', 'file_id']);
  assert.ok(Object.values(properties).every(({ type }) => type === 'string'));
  assert.ok(tools.some(({ name }) => name === 'dispatch_task'));
  return tools;
}

test('ChatGPT attachment tools on AgentLoop transports', { timeout: 30000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentloop-attachments-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await Promise.all([
    fs.cp(path.join(repo, 'src'), path.join(root, 'src'), { recursive: true }),
    fs.cp(path.join(repo, 'tools', 'status-mcp.cjs'), path.join(root, 'tools', 'status-mcp.cjs')),
    fs.copyFile(path.join(repo, 'bridge.js'), path.join(root, 'bridge.js')),
    fs.copyFile(path.join(__dirname, 'fixtures', 'attachment-runtime.cjs'), path.join(root, 'attachment-runtime.cjs')),
  ]);

  await t.test('tunnel stdio preserves file metadata, downloads bytes and hands Codex the path', async t => {
    const workspace = path.join(root, 'existing-workspace');
    const child = start(t, root, 'tools/status-mcp.cjs', workspace);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 0;
    const rpc = async (method, params) => {
      const request = { jsonrpc: '2.0', id: ++id, method, params };
      child.stdin.write(JSON.stringify(request) + '\n');
      const { value } = await lines.next();
      const reply = JSON.parse(value);
      assert.equal(reply.id, request.id);
      assert.equal(reply.error, undefined);
      return reply.result;
    };
    assert.ok((await rpc('initialize', { protocolVersion: '2025-06-18' })).capabilities.tools);
    const tools = await inspectTools(rpc);
    assert.ok(!tools.some(({ name }) => name === 'share_output_file'));

    const file = attachment('markdown', { file_name: '笔记.md', mime_type: 'text/markdown' });
    const firstReply = await callReceive(rpc, file);
    const first = firstReply.structuredContent;
    const second = (await callReceive(rpc, {
      ...file,
      download_url: file.download_url.replace('files.oaiusercontent.com', 'oaisdmntprwestus3.blob.core.windows.net'),
    })).structuredContent;
    const unnamed = (await callReceive(rpc, attachment())).structuredContent;
    assert.deepEqual(JSON.parse(firstReply.content[0].text), first);
    assert.notEqual(first.absolutePath, second.absolutePath);
    assert.equal(path.basename(unnamed.absolutePath), 'attachment.bin');
    for (const result of [first, second, unnamed]) {
      assert.equal(result.bytes, markdown.length);
      assert.equal(result.absolutePath, path.join(workspace, result.path));
      assert.deepEqual(await fs.readFile(result.absolutePath), markdown);
    }

    for (const prompt of ['Plain text task', `Read the attachment\n${first.absolutePath}`]) {
      const task = { project: '素材动效库', title: 'Verify foreground', prompt };
      const result = await rpc('tools/call', { name: 'dispatch_task', arguments: task });
      assert.deepEqual(result.structuredContent, { ...task, submitted: true });
    }

    async function rejects(file, expected) {
      const result = await callReceive(rpc, file);
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, expected);
      assert.doesNotMatch(JSON.stringify(result), /fixture-secret|file_fixture/);
    }

    await rejects(undefined, /Expected a ChatGPT file attachment/);
    await rejects({ file_id: 'file_fixture' }, /download_url and file_id/);
    await rejects(attachment('markdown', { download_url: 'invalid fixture-secret' }), /Invalid attachment download URL/);
    await rejects(attachment('markdown', { download_url: 'https://example.invalid/fixture-secret' }), /Unsupported attachment origin/);
    await rejects(attachment('markdown', { download_url: 'https://another-account.blob.core.windows.net/markdown' }), /Unsupported attachment origin/);
    await rejects(attachment('markdown', { file_name: '..\\筆記.md' }), /Invalid filename/);
    await rejects(attachment('expired'), /HTTP 403/);
    await rejects(attachment('redirect'), /redirected/);
    await rejects(attachment('network-error'), /Attachment transfer failed/);
    await rejects(attachment('declared-too-large'), /32 MiB/);

    const boundary = (await callReceive(rpc, attachment('at-limit'))).structuredContent;
    assert.equal(boundary.bytes, limit);
    assert.equal((await fs.stat(boundary.absolutePath)).size, limit);
    const inbox = path.join(workspace, 'inbox');
    assert.equal((await fs.readdir(inbox)).length, 4);
    await rejects(attachment('over-limit'), /32 MiB/);
    assert.equal((await fs.readdir(inbox)).length, 4);
  });

  await t.test('local HTTP keeps its existing file share and uses the same attachment tool', async t => {
    const reservation = http.createServer().listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const { port } = reservation.address();
    await new Promise((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
    await fs.writeFile(path.join(root, 'config.json'), JSON.stringify({ mcpBridge: { port } }));
    await fs.mkdir(path.join(root, 'state'), { recursive: true });
    await fs.writeFile(path.join(root, 'state', 'mcp-token'), fixtureToken);
    start(t, root, 'bridge.js');
    const endpoint = `http://127.0.0.1:${port}/mcp`;
    let id = 0;
    const rpc = async (method, params, headers = {}) => {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${fixtureToken}`, 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
      });
      assert.equal(response.status, 200);
      const reply = await response.json();
      assert.equal(reply.id, id);
      assert.equal(reply.error, undefined);
      return reply.result;
    };
    for (let attempt = 0; ; attempt++) {
      try {
        await rpc('ping');
        break;
      } catch (error) {
        if (error.cause?.code !== 'ECONNREFUSED' || attempt >= 40) throw error;
        await delay(25);
      }
    }
    assert.ok((await inspectTools(rpc)).some(({ name }) => name === 'share_output_file'));
    const received = (await callReceive(rpc, attachment())).structuredContent;
    assert.deepEqual(await fs.readFile(received.absolutePath), markdown);

    const outbox = path.join(root, 'workspace', 'outbox');
    await fs.mkdir(outbox);
    await fs.writeFile(path.join(outbox, 'notes.md'), markdown);
    const shared = await rpc('tools/call', { name: 'share_output_file', arguments: { filename: 'notes.md' } });
    const download = await fetch(shared.content[0].text);
    assert.equal(download.status, 200);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), markdown);
  });
});
