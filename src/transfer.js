const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createWriteStream } = require('node:fs');

const workspace = path.resolve(__dirname, '../workspace');
const limit = 32 * 1024 * 1024;
const links = new Map();
const text = value => ({ content: [{ type: 'text', text: value }] });
const fileSchema = {
  type: 'object', properties: Object.fromEntries(['download_url', 'file_id', 'mime_type', 'file_name'].map(key => [key, { type: 'string' }])),
  required: ['download_url', 'file_id'],
};
const tools = [
  { name: 'receive_attachment', description: 'Receive a ChatGPT attachment in the dispatch workspace. Include its returned relative path in the task prompt.',
    inputSchema: {type:'object', properties:{file:fileSchema}, required:['file']}, _meta:{'openai/fileParams':['file']} },
  { name: 'share_output_file', description: 'Create a 15-minute download link for a finished file placed directly in workspace/outbox. Return the link to the user.',
    inputSchema: {type:'object', properties:{filename:{type:'string'}}, required:['filename']} },
];

function safeName(name) {
  if (typeof name !== 'string' || !name || name.length > 180 || /[<>:"/\\|?*\x00-\x1f]/.test(name) || /[. ]$/.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)) throw Error('Invalid filename.');
  return name;
}

async function directory(name) {
  const dir = path.join(workspace, name);
  await fs.mkdir(dir, { recursive: true });
  if (path.relative(await fs.realpath(workspace), await fs.realpath(dir)) !== name) throw Error('Invalid transfer directory.');
  return dir;
}

async function receive(file) {
  const url = new URL(file.download_url);
  if (url.protocol !== 'https:' || url.port || url.username || url.password ||
      !/(^|\.)(oaiusercontent\.com|chatgpt\.com|openai\.com)$/.test(url.hostname)) throw Error('Unsupported attachment origin.');
  const filename = safeName(file.file_name || 'attachment.bin');
  const response = await fetch(url, {redirect:'error', signal:AbortSignal.timeout(90000)});
  if (!response.ok || !response.body) throw Error('Attachment download failed. Reattach the file and retry.');
  const folder = await fs.mkdtemp(path.join(await directory('inbox'), 'upload-'));
  const dest = path.join(folder, filename);
  let bytes = 0;
  const counter = new Transform({transform(chunk, enc, done) {
    bytes += chunk.length;
    if (bytes > limit) return done(Error('File exceeds 32 MiB.'));
    done(null, chunk);
  }});
  try {
    await pipeline(Readable.fromWeb(response.body), counter, createWriteStream(dest,{flags:'wx'}));
    return text(JSON.stringify({path:path.relative(workspace,dest), bytes}));
  } catch (error) {
    await fs.rm(folder, {recursive:true, force:true});
    throw error;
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
module.exports = {tools,receive,share,download};
