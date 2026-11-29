const { createInterface } = require('node:readline');
const { tools, callTool } = require('../src/tools');

const input = createInterface({ input: process.stdin, terminal: false });

function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
}

input.on('line', async line => {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    send({ id: null, error: { code: -32700, message: 'Invalid JSON' } });
    return;
  }
  if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    send({ id: null, error: { code: -32600, message: 'Invalid request' } });
    return;
  }
  if (!Object.hasOwn(request, 'id')) return;

  const { id, method, params } = request;
  try {
    switch (method) {
      case 'initialize':
        send({ id, result: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'agentloop', version: '1.1.0' },
        } });
        break;
      case 'ping':
        send({ id, result: {} });
        break;
      case 'tools/list':
        send({ id, result: { tools } });
        break;
      case 'tools/call':
        if (!tools.some(tool => tool.name === params?.name)) {
          send({ id, error: { code: -32602, message: 'Unknown tool' } });
          break;
        }
        send({ id, result: await callTool(params) });
        break;
      default:
        send({ id, error: { code: -32601, message: 'Method not found' } });
    }
  } catch {
    send({ id, error: { code: -32603, message: 'AgentLoop request failed' } });
  }
});
