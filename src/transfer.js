const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createWriteStream } = require('node:fs');

const workspace = path.resolve(process.env.AGENTLOOP_WORKSPACE_PATH || path.join(__dirname, '../workspace'));
const limit = 32 * 1024 * 1024;
const chatgptAttachmentStorageHost = 'oaisdmntprwestus3.blob.core.windows.net';
const links = new Map();
const text = value => ({ content: [{ type: 'text', text: value }] });
const receiveTool = {
  name: 'receive_attachment',
  description: 'Save a file attached in ChatGPT to the AgentLoop inbox. When sending this file to Codex, call this tool first and include the returned absolutePath in the task prompt.',
  inputSchema: {
    type: 'object',
    properties: {
      file: {
        type: 'object',
        properties: {
          download_url: { type: 'string' },
          file_id: { type: 'string' },
          mime_type: { type: 'string' },
          file_name: { type: 'string' },
        },
        required: ['download_url', 'file_id'],
        additionalProperties: false,
      },
    },
    required: ['file'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  _meta: { 'openai/fileParams': ['file'] },
};

const shareTool = {
  name: 'share_output_file',
  description: 'Create a 15-minute download link for a finished file placed directly in workspace/outbox. Return the link to the user.',
  inputSchema: { type: 'object', properties: { filename: { type: 'string' } }, required: ['filename'] },
};

class AttachmentError extends Error {}

function safeName(name) {
  const deviceName = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(\.|$)/i;
  if (typeof name !== 'string' || !name || name.length > 180 ||
      /[<>:"/\\|?*\x00-\x1f]/.test(name) || /[. ]$/.test(name) || deviceName.test(name)) {
    throw new AttachmentError('Invalid filename.');
  }
  return name;
}

async function directory(name) {
  const dir = path.join(workspace, name);
  await fs.mkdir(dir, { recursive: true });
  if (path.relative(await fs.realpath(workspace), await fs.realpath(dir)) !== name) throw Error('Invalid transfer directory.');
  return dir;
}

async function receive(file) {
  if (typeof file?.file_id !== 'string' || !file.file_id.trim() ||
      typeof file.download_url !== 'string' || !file.download_url.trim()) {
    throw new AttachmentError('Expected a ChatGPT file attachment with download_url and file_id. Attach the file and retry.');
  }
  let url;
  try {
    url = new URL(file.download_url);
  } catch {
    throw new AttachmentError('Invalid attachment download URL. Reattach the file and retry.');
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password) {
    throw new AttachmentError('Unsupported attachment origin. Expected a plain HTTPS origin on the default port.');
  }
  if (url.hostname !== chatgptAttachmentStorageHost &&
      !/(^|\.)(oaiusercontent\.com|chatgpt\.com|openai\.com)$/.test(url.hostname)) {
    throw new AttachmentError('Unsupported attachment origin. The download host is outside the configured OpenAI domains.');
  }
  const filename = safeName(file.file_name === undefined ? 'attachment.bin' : file.file_name);
  const signal = AbortSignal.timeout(90000);
  let folder;
  let response;
  let bytes = 0;
  try {
    response = await fetch(url, { redirect: 'manual', signal });
    if (response.status >= 300 && response.status < 400) {
      throw new AttachmentError('Attachment download redirected. Reattach the file and retry.');
    }
    if (response.status !== 200 || !response.body) {
      throw new AttachmentError(`Attachment download failed (HTTP ${response.status}). Reattach the file and retry.`);
    }
    if (Number(response.headers.get('content-length')) > limit) {
      throw new AttachmentError('Attachment exceeds 32 MiB.');
    }

    folder = await fs.mkdtemp(path.join(await directory('inbox'), 'upload-'));
    const dest = path.join(folder, filename);
    const counter = new Transform({
      transform(chunk, encoding, done) {
        bytes += chunk.length;
        if (bytes > limit) return done(new AttachmentError('Attachment exceeds 32 MiB.'));
        done(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body), counter, createWriteStream(dest, { flags: 'wx' }), { signal });
    return { path: path.relative(workspace, dest), absolutePath: dest, bytes };
  } catch (error) {
    if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
    if (folder) await fs.rm(folder, { recursive: true, force: true }).catch(() => {});
    if (error instanceof AttachmentError) throw error;
    if (signal.aborted) throw new AttachmentError('Attachment download timed out. Reattach the file and retry.');
    throw new AttachmentError('Attachment transfer failed. Reattach the file and retry. If it persists, check connectivity and inbox storage.');
  }
}

async function share(filename, origin) {
  safeName(filename);
  const dir = await directory('outbox');
  const file = path.join(dir,filename);
  if ((await fs.lstat(file)).isSymbolicLink() || path.relative(dir,await fs.realpath(file)) !== filename) throw Error('Invalid output file.');
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw Error('Expected a regular output up to 32 MiB.');
  if (links.size >= 128) throw Error('Too many active downloads. Retry after a link expires.');
  const id = randomBytes(32).toString('hex');
  const entry = {filename, data:await fs.readFile(file)};
  let total = entry.data.length;
  for (const existing of links.values()) total += existing.data.length;
  if (entry.data.length > limit || total > limit * 4) throw Error('Download capacity exceeded.');
  links.set(id,entry);
  setTimeout(() => links.delete(id),900000).unref();
  return text(new URL('/downloads/' + id, origin).href);
}

function download(req,res,pathname) {
  const entry = links.get(pathname.slice('/downloads/'.length));
  if (!entry || req.method !== 'GET') { res.writeHead(404); res.end(); return; }
  res.writeHead(200, {'cache-control':'no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff','content-type':'application/octet-stream','content-length':entry.data.length,
    'content-disposition':"attachment; filename*=UTF-8''" + encodeURIComponent(entry.filename).replace(/'/g,'%27')});
  res.end(entry.data);
}
module.exports = { receiveTool, shareTool, receive, share, download };
