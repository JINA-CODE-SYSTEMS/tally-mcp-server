// Starts an MCP server command the way an AI app does (spawn, JSON-RPC over stdin/stdout) and reports
// what it finds. Used by test-msix-install.ps1 against the installed package's claudally-mcp alias.
// Usage: node mcp-check.mjs <command> [--hidden] [--kill-test]
//   --hidden     start it the way an Electron app does (windowsHide: no console at all), and report
//                whether it or its children put a window on the desktop.
//   --kill-test  after the handshake, kill the command and report whether its child processes died.
import { spawn, spawnSync } from 'node:child_process';

const [command, ...flags] = process.argv.slice(2);
const killTest = flags.includes('--kill-test');
const hidden = flags.includes('--hidden');
const out = { command, hidden, ok: false };

const child = spawn(command, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: hidden, env: { ...process.env, CLAUDALLY_NO_SIGHTING: '1' } });
let buffer = '';
let stderr = '';
let finished = false;
const waiting = new Map();
let nextId = 0;

const finish = (extra) => {
  if (finished) return;
  finished = true;
  Object.assign(out, extra);
  out.stderr = stderr.slice(-500);
  console.log(JSON.stringify(out));
  try { child.kill(); } catch { /* already gone */ }
  process.exit(0);
};

child.on('error', err => finish({ error: `spawn failed: ${err.code || ''} ${err.message}` }));
child.on('exit', code => { if (!out.exiting) finish({ error: `server exited early with code ${code}` }); });
child.stderr.on('data', d => { stderr += d; });
child.stdout.on('data', d => {
  buffer += d;
  let i;
  while ((i = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, i).trim();
    buffer = buffer.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { out.nonJsonStdout = (out.nonJsonStdout || 0) + 1; continue; }
    if (waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); }
  }
});

const send = (method, params) => new Promise(resolve => {
  const id = ++nextId;
  waiting.set(id, resolve);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});
const powershell = (script) => (spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 30000 }).stdout || '').trim();
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

setTimeout(() => finish({ error: 'timed out after 120s' }), 120000);

const init = await send('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'msix-check', version: '1' } });
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
out.server = init.result?.serverInfo?.name;
out.version = init.result?.serverInfo?.version;
const tools = await send('tools/list', {});
out.tools = (tools.result?.tools || []).length;

// `status` works with no Tally running, and reports READONLY_MODE: the test uses that to prove the
// server read the .env in the state folder.
const status = await send('tools/call', { name: 'status', arguments: {} });
try { out.readonly = JSON.parse(status.result.content.map(c => c.text).join('')).readonly; } catch { out.statusError = JSON.stringify(status.error || status.result).slice(0, 300); }
out.ok = out.tools > 0;

// Which of the command's processes own a visible top-level window (a console window counts)?
// MainWindowHandle is 0 for a process with no visible window.
const descendants = powershell(`(Get-CimInstance Win32_Process -Filter "ParentProcessId = ${child.pid}" | ForEach-Object { $_.ProcessId }) -join ','`).split(',').filter(Boolean);
const windowOf = (pids) => powershell(`(Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { $_.ProcessName + ':' + $_.Id }) -join ','`).split(',').filter(Boolean);
out.processes = [String(child.pid), ...descendants];
out.withVisibleWindow = windowOf(out.processes);

if (killTest) {
  const childPids = powershell(`(Get-CimInstance Win32_Process -Filter "ParentProcessId = ${child.pid}" | ForEach-Object { $_.ProcessId }) -join ','`).split(',').filter(Boolean);
  out.exiting = true;
  child.kill();
  await sleep(3000);
  const alive = childPids.length ? powershell(`(Get-Process -Id ${childPids.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { $_.Id }) -join ','`).split(',').filter(Boolean) : [];
  out.killTest = { launcherPid: child.pid, childPids, stillAlive: alive, passed: childPids.length > 0 && alive.length === 0 };
}
out.exiting = true;
finish({});
