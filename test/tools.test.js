const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');

const tools = require('../src/tools');
const codexDesktop = require('../src/codex-desktop');
const store = require('../src/store');

test('structuredContent only ever carries a JSON object', () => {
  assert.deepEqual(tools.structuredValue({ delivered: true }), { delivered: true });
  assert.deepEqual(tools.structuredValue([{ id: 'a' }, { id: 'b' }]), { ok: true });
  assert.deepEqual(tools.structuredValue([]), { ok: true });
  assert.deepEqual(tools.structuredValue(null), { ok: true });
  assert.deepEqual(tools.structuredValue('queued'), { ok: true });
});

test('every tool advertises an object input schema', () => {
  for (const tool of tools.tools) {
    assert.equal(tool.inputSchema.type, 'object');
  }
});

const task = { title: 'Plan the work', prompt: '# Planning notes\n' };

function call(name, args) {
  return tools.callTool({ name, arguments: args });
}

test('one-shot Codex dispatch defaults to the selected desktop project', async (t) => {
  const desktopResult = { threadId: 'stub-thread', threadUrl: 'codex://threads/stub-thread', submitted: true };
  const desktop = t.mock.method(codexDesktop, 'dispatchForeground', async () => desktopResult);
  const daemon = t.mock.method(http, 'request', () => assert.fail('unexpected daemon request'));
  const originalTimeout = store.config.taskTimeoutMin;
  t.after(() => { store.config.taskTimeoutMin = originalTimeout; });
  store.config.taskTimeoutMin = 30;

  for (const [name, selection] of [
    ['dispatch_task', { project: ' 素材动效库 ' }],
    ['dispatch_task', { engine: 'codex', project: 'D:/projects/motion' }],
    ['dispatch_task', { mode: 'foreground', project: 'project-id' }],
    ['dispatch_foreground', { project: '素材动效库' }],
  ]) {
    const result = await call(name, { ...task, ...selection });
    assert.deepEqual(result.structuredContent, desktopResult);
    assert.deepEqual(desktop.mock.calls.at(-1).arguments[0], {
      ...task, project: selection.project.trim(), timeoutMinutes: 30,
    });
  }
  assert.equal(desktop.mock.callCount(), 4);
  assert.equal(daemon.mock.callCount(), 0);
});

test('foreground project errors leave the background queue untouched', async (t) => {
  const desktop = t.mock.method(codexDesktop, 'dispatchForeground', async () => {
    throw new Error('Codex project not found.');
  });
  const daemon = t.mock.method(http, 'request', () => assert.fail('unexpected daemon request'));

  for (const selection of [{}, { engine: 'codex', project: '   ' }]) {
    const result = await call('dispatch_task', { ...task, ...selection });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Ask the user.*project ID/);
  }
  assert.equal(desktop.mock.callCount(), 0);

  const missingProject = await call('dispatch_task', { ...task, project: 'Unknown project' });
  assert.equal(missingProject.isError, true);
  assert.match(missingProject.content[0].text, /project not found/);
  const conflict = await call('dispatch_task', { ...task, engine: 'claude', mode: 'foreground' });
  assert.equal(conflict.isError, true);
  assert.equal(desktop.mock.callCount(), 1);
  assert.equal(daemon.mock.callCount(), 0);
});

test('explicit background, Claude and worker/critic loops use the daemon', async (t) => {
  const desktop = t.mock.method(codexDesktop, 'dispatchForeground', () => assert.fail('unexpected desktop dispatch'));
  const requests = [];
  const daemon = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push([req.url, JSON.parse(body)]);
    res.writeHead(201).end(JSON.stringify({ id: 'stub-queue-id' }));
  });
  daemon.listen(0, '127.0.0.1');
  const originalPort = store.config.dashboardPort;
  t.after(async () => {
    store.config.dashboardPort = originalPort;
    await new Promise((resolve) => daemon.close(resolve));
  });
  await once(daemon, 'listening');
  store.config.dashboardPort = daemon.address().port;

  for (const [name, args] of [
    ['dispatch_task', { ...task, engine: 'codex', mode: 'background' }],
    ['dispatch_task', { ...task, mode: 'background' }],
    ['dispatch_task', { ...task, engine: 'claude' }],
    ['start_loop', { project: 'D:/projects/motion', engine: 'codex', maxCycles: 2 }],
  ]) {
    const result = await call(name, args);
    assert.deepEqual(result.structuredContent, { id: 'stub-queue-id' });
  }
  assert.deepEqual(requests, [
    ['/api/dispatch', { ...task, engine: 'codex', source: 'mcp' }],
    ['/api/dispatch', { ...task, source: 'mcp' }],
    ['/api/dispatch', { ...task, engine: 'claude', source: 'mcp' }],
    ['/api/loop', { project: 'D:/projects/motion', maxCycles: 2, engine: 'codex', source: 'mcp' }],
  ]);
  assert.equal(desktop.mock.callCount(), 0);
});
