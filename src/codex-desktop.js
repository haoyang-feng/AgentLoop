const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const readline = require('node:readline');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const startupTimeoutMs = 20000;
const threadIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

async function runPowerShell(script, env = process.env) {
  const encoded = Buffer.from(
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new(); ' + script, 'utf16le',
  ).toString('base64');
  const { stdout } = await exec('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded,
  ], { env, timeout: 8000, windowsHide: true });
  return stdout.trim();
}

async function desktopCli() {
  const executable = await runPowerShell(
    '$app = Get-AppxPackage -Name OpenAI.Codex; ' +
    'if ($app) { Join-Path $app.InstallLocation "app/resources/codex.exe" }',
  );
  if (!executable || !(await fs.stat(executable).catch(() => null))?.isFile()) {
    throw new Error('Install or update the Codex desktop app on the AgentLoop Windows host.');
  }
  return executable;
}

function connect(executable) {
  const child = spawn(executable, ['app-server'], {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const pending = new Map();
  let nextId = 0;
  let run;
  let stopped = false;
  const timeout = setTimeout(() => close(new Error('Codex desktop dispatch timed out.')), startupTimeoutMs);
  const lines = readline.createInterface({ input: child.stdout });

  function close(error) {
    if (stopped) return;
    stopped = true;
    clearTimeout(timeout);
    clearTimeout(run?.timer);
    for (const request of pending.values()) request.reject(error);
    pending.clear();
    lines.close();
    child.stdin.destroy();
    if (child.exitCode === null) child.kill();
  }

  function send(message) {
    child.stdin.write(JSON.stringify(message) + '\n');
  }

  child.once('error', close);
  child.stdin.on('error', close);
  child.once('exit', (code) => close(new Error('Codex App Server closed (exit ' + code + ').')));
  lines.on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.method === 'turn/completed' && message.params?.threadId === run?.threadId) {
      clearTimeout(run.timer);
      // EOF lets App Server finish flushing the final turn to the desktop history.
      child.stdin.end();
    } else if (message.method && message.id !== undefined) {
      send({ id: message.id, error: { code: -32601, message: 'Interactive approval requires a Codex desktop turn.' } });
    } else {
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      if (message.error) request.reject(new Error(request.method + ': ' + message.error.message));
      else request.resolve(message.result);
    }
  });

  return {
    close,
    send,
    request(method, params) {
      if (stopped) return Promise.reject(new Error('Codex App Server is unavailable.'));
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, { resolve, reject, method });
        send({ id, method, params });
      });
    },
    trackTurn(threadId, timeoutMs) {
      run = { threadId, timer: setTimeout(() => close(new Error('Codex task timed out.')), timeoutMs) };
    },
    ready() {
      clearTimeout(timeout);
    },
  };
}

function sameFolder(left, right) {
  return path.isAbsolute(right) && path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
}

function projectMatches(project, selector) {
  return project.id === selector || project.name.toLowerCase() === selector.toLowerCase()
    || project.roots.some(({ path: root }) => sameFolder(root, selector));
}

async function findProject(client, selector) {
  const matches = [];
  let cursor = null;
  do {
    const page = await client.request('project/list', { cursor });
    matches.push(...page.data.filter((project) => projectMatches(project, selector)));
    cursor = page.nextCursor;
  } while (cursor);
  if (matches.length !== 1) {
    throw new Error(matches.length
      ? 'Multiple Codex projects matched. Use the full folder path or project ID.'
      : 'Codex project not found. Use an existing desktop project name or its full folder path.');
  }
  return matches[0];
}

async function openCodex(threadUrl) {
  await runPowerShell(
    '$ErrorActionPreference = "Stop"; Start-Process -FilePath $env:AGENTLOOP_CODEX_THREAD_URL',
    { ...process.env, AGENTLOOP_CODEX_THREAD_URL: threadUrl },
  );
}

async function dispatchForeground({ project, title, prompt, timeoutMinutes }) {
  if (process.platform !== 'win32') throw new Error('Codex desktop dispatch is supported on Windows.');
  const client = connect(await desktopCli());
  let threadId;
  let threadUrl;
  try {
    await client.request('initialize', {
      clientInfo: { name: 'agentloop', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    });
    client.send({ method: 'initialized' });
    const target = await findProject(client, project);
    const root = target.roots.find(({ path: folder }) => sameFolder(folder, project));
    const cwd = (root || target.roots[0])?.path;
    if (!cwd || !path.isAbsolute(cwd) || !(await fs.stat(cwd).catch(() => null))?.isDirectory()) {
      throw new Error('The selected Codex project folder is unavailable on this computer.');
    }

    const { thread } = await client.request('thread/start', {
      cwd,
      projectId: target.id,
      serviceName: 'agentloop',
      sandbox: 'workspace-write',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
      config: { 'sandbox_workspace_write.network_access': false },
    });
    threadId = thread.id;
    if (!threadIdPattern.test(threadId)) throw new Error('Codex returned an invalid thread ID.');
    threadUrl = 'codex://threads/' + threadId;
    await client.request('thread/name/set', { threadId, name: title });
    client.trackTurn(threadId, timeoutMinutes * 60000);
    await client.request('turn/start', {
      threadId,
      input: [{ type: 'text', text: prompt, text_elements: [] }],
    });
    client.ready();
  } catch (error) {
    client.close(error);
    throw error;
  }

  try {
    await openCodex(threadUrl);
    return { threadId, threadUrl, submitted: true, desktopOpenRequested: true };
  } catch {
    return { threadId, threadUrl, submitted: true, desktopOpenRequested: false };
  }
}

module.exports = { dispatchForeground };
