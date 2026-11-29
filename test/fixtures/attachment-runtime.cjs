const assert = require('node:assert/strict');
const fs = require('node:fs/promises');

const markdown = Buffer.from('\ufeff# 附件\r\n原始字节 ☕\r\n');
const mebibyte = 1024 * 1024;

global.fetch = async (url, options) => {
  assert.equal(options.redirect, 'manual');
  assert.deepEqual(Object.keys(options).sort(), ['redirect', 'signal']);
  assert.equal(url.search, '?signature=fixture-secret');
  switch (url.pathname) {
    case '/expired':
      return new Response('fixture-secret', { status: 403 });
    case '/redirect':
      return Response.redirect('https://example.invalid/fixture-secret');
    case '/network-error':
      throw new Error(url.href);
    case '/declared-too-large':
      return new Response(markdown, { headers: { 'content-length': String(32 * mebibyte + 1) } });
    case '/at-limit':
    case '/over-limit': {
      const chunk = new Uint8Array(mebibyte).fill(97);
      let remaining = 32;
      return new Response(new ReadableStream({
        pull(controller) {
          if (remaining-- > 0) {
            controller.enqueue(chunk);
            return;
          }
          if (url.pathname === '/over-limit') controller.enqueue(chunk.subarray(0, 1));
          controller.close();
        },
      }));
    }
    default:
      assert.equal(url.pathname, '/markdown');
      return new Response(markdown);
  }
};

require('./src/codex-desktop').dispatchForeground = async ({ project, title, prompt }) => {
  const attachment = prompt.split('\n')[1];
  if (attachment) assert.deepEqual(await fs.readFile(attachment), markdown);
  return { project, title, prompt, submitted: true };
};
