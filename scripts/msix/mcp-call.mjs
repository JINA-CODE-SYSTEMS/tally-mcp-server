// Starts an MCP server command the way an AI app does and calls a list of tools on it.
// Usage: node mcp-call.mjs <command> <calls.json> [--hidden]
//   calls.json  a JSON array of { "name": "...", "args": { ... } }
//   --hidden    start the command with no console (windowsHide), as Electron apps do
// What it prints is safe to paste anywhere: outcomes only, never a screenshot, company name or figure.
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const [command, callsFile, ...flags] = process.argv.slice(2);
const hidden = flags.includes('--hidden');
const calls = JSON.parse(fs.readFileSync(callsFile, 'utf8'));
const out = { command, hidden, ok: false, calls: [] };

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
  out.stderrTail = stderr.split('\n').filter(l => !l.startsWith('[audit]')).join('\n').slice(-400);
  console.log(JSON.stringify(out));
  try { child.kill(); } catch { /* already gone */ }
  process.exit(0);
};

child.on('error', err => finish({ error: `spawn failed: ${err.code || ''} ${err.message}` }));
child.on('exit', code => finish({ error: `server exited early with code ${code}` }));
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

const send = (method, params, timeoutMs = 120000) => new Promise(resolve => {
  const id = ++nextId;
  const timer = setTimeout(() => { waiting.delete(id); resolve({ timedOut: true }); }, timeoutMs);
  waiting.set(id, msg => { clearTimeout(timer); resolve(msg); });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});

const init = await send('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'msix-surface-test', version: '1' } }, 60000);
if (init.timedOut) finish({ error: 'initialize timed out' });
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
out.version = init.result?.serverInfo?.version;
const tools = await send('tools/list', {});
out.tools = (tools.result?.tools || []).length;
out.ok = out.tools > 0;

for (const c of calls) {
  const started = Date.now();
  const r = await send('tools/call', { name: c.name, arguments: c.args || {} });
  const call = { name: c.name, ms: Date.now() - started };
  if (r.timedOut) call.error = 'timed out';
  else if (r.error) call.error = `${r.error.code} ${r.error.message}`.slice(0, 300);
  else {
    const content = r.result?.content || [];
    const text = content.filter(x => x.type === 'text').map(x => x.text).join('\n');
    const image = content.find(x => x.type === 'image');
    call.isError = !!r.result?.isError;
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* not JSON */ }
    call.code = r.result?.structuredContent?.code || parsed?.code;
    if (image) call.imageChars = (image.data || '').length;
    if (c.name === 'status' && parsed) {
      call.status = { tallyReachable: parsed.tallyReachable, xmlServer: parsed.xmlServer, tallyLocation: parsed.tallyLocation, tallyRunning: parsed.tallyRunning, guiAvailable: parsed.guiAvailable, guiUnavailableReason: parsed.guiUnavailableReason, readonly: parsed.readonly, companyOpen: !!parsed.company };
    } else if (call.isError && parsed) {
      call.message = String(parsed.message || '').slice(0, 200);
    }
  }
  out.calls.push(call);
}
finish({});
