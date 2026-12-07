#!/usr/bin/env node
// Message and steer delivery acceptance for the phone Web OSS build. Runs a
// real CLI execution end against a local Streams server, registers two fake
// ACP agents (request-channel and prompt-channel steer), and drives a 390x844
// headless browser through five delivery scenarios. Every verdict comes from
// the receiving side: the fake agents' JSONL receipt logs (primary), the CLI's
// own log, and an independent reader that re-reads the session from the local
// server. Screenshots are supporting evidence only.
//
//   node apps/web-oss/scripts/msg-delivery-check.mjs DIST PROOF_DIR
//
// Exit code is the verdict; delivery.json lands in PROOF_DIR. The whole run is
// capped at ten minutes.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const TOTAL_TIMEOUT_MS = 10 * 60 * 1000;
const runStartedAt = Date.now();
const runId = `w${Date.now().toString(36)}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const iso = (ms) => new Date(ms).toISOString();

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(scriptDir, '..', '..', '..');
const fakeAgentPath = path.join(scriptDir, 'msg-delivery-fake-agent.mjs');
const leaseShimPath = path.join(scriptDir, 'msg-delivery-lease-port.mjs');
const cliEntry = path.join(root, 'apps', 'cli', 'dist-dev', 'index.js');
const loroBin = path.join(root, 'packages', 'loro-streams-rpc', 'node_modules', '.bin', 'loro');

const [distArg, proofArg] = process.argv.slice(2);
if (!distArg || !proofArg) {
  console.error('Usage: node apps/web-oss/scripts/msg-delivery-check.mjs DIST PROOF_DIR');
  process.exit(2);
}
const dist = path.resolve(distArg);
const proof = path.resolve(proofArg);

const failFast = async (message) => {
  console.error(`SETUP FAIL: ${message}`);
  throw new Error(message);
};

{
  const distReady = await fsp.stat(path.join(dist, 'index.html')).then((entry) => entry.isFile(), () => false);
  if (!distReady) await failFast(`missing built web dist at ${dist}`);
}
for (const required of [cliEntry, loroBin, fakeAgentPath, leaseShimPath]) {
  const ok = await fsp.stat(required).then((entry) => entry.isFile() || entry.isSymbolicLink(), () => false);
  if (!ok) await failFast(`missing ${required}`);
}

const dirs = {
  runtime: path.join(proof, 'runtime'),
  logs: path.join(proof, 'logs'),
  shots: path.join(proof, 'shots'),
  control: path.join(proof, 'control'),
  agent: path.join(proof, 'agent'),
};
// The fake agents append to their receipt logs, so a re-run against the same
// proof dir must start from a clean slate or counts carry over.
for (const dir of Object.values(dirs)) {
  await fsp.rm(dir, { recursive: true, force: true });
}
for (const dir of Object.values(dirs)) await fsp.mkdir(dir, { recursive: true });
const homeDir = path.join(dirs.runtime, 'home');
const tmpDir = path.join(dirs.runtime, 'tmp');
// Isolated but short: the CLI binds three Unix sockets under `<data>/run/`
// (probe, control, loro-data-plane) and macOS caps sun_path at 103 bytes, which
// the evidence-dir prefix alone nearly spends. A fresh /tmp directory keeps
// every isolation property (no operator state, run-scoped) while leaving the
// path budget open; the symlink below keeps it discoverable from the evidence.
const dataDir = fs.mkdtempSync('/tmp/lody-msg-delivery-');
await fsp.rm(path.join(dirs.runtime, 'lody-data'), { recursive: true, force: true });
await fsp.symlink(dataDir, path.join(dirs.runtime, 'lody-data'));
for (const dir of [homeDir, tmpDir, dataDir]) await fsp.mkdir(dir, { recursive: true });
if (Buffer.byteLength(path.join(dataDir, 'run', 'lody-oss-loro-data-plane.sock')) > 103) {
  await failFast(`LODY_DATA_DIR too long for its Unix sockets: ${dataDir}`);
}
process.on('exit', () => {
  try {
    fs.cpSync(path.join(dataDir, 'logs'), path.join(dirs.logs, 'cli-file-logs'), { recursive: true });
  } catch {}
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const logFile = (name) => path.join(dirs.logs, name);
const proxyLog = fs.createWriteStream(logFile('proxy-events.jsonl'), { flags: 'a' });
const cliLog = fs.createWriteStream(logFile('cli.log'), { flags: 'a' });
const loroLog = fs.createWriteStream(logFile('loro.log'), { flags: 'a' });
const appendJsonl = (file, value) => fsp.appendFile(file, JSON.stringify(value) + '\n');

// ── Ports ───────────────────────────────────────────────────────────────────
const portIsFree = (port) =>
  new Promise((resolve) => {
    const probe = net.connect({ host: '127.0.0.1', port });
    probe.once('connect', () => { probe.destroy(); resolve(false); });
    probe.once('error', () => resolve(true));
  });
const pickBasePort = async () => {
  for (let attempt = 0; attempt < 40; attempt++) {
    const probe = net.createServer();
    const port = await new Promise((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => resolve(probe.address().port));
    });
    probe.close();
    const needed = [port, port + 1, port + 2, port + 3, port + 4, port + 5, port + 6, port + 7];
    if ((await Promise.all(needed.map(portIsFree))).every(Boolean)) return port;
  }
  await failFast('could not reserve seven loopback ports');
};
const basePort = await pickBasePort();
const ports = {
  streams: basePort + 1,
  web: basePort + 2,
  lease: basePort + 3,
  browserRpcRes: basePort + 4,
  browserSession: basePort + 5,
  browserOther: basePort + 6,
  cli: basePort + 7,
};
const webOrigin = `http://127.0.0.1:${ports.web}`;
const cliOrigin = `http://127.0.0.1:${ports.cli}`;
console.log(`[ports] base=${basePort} web=${ports.web} cli=${ports.cli} streams=${ports.streams} lease=${ports.lease} splits=${ports.browserRpcRes},${ports.browserSession},${ports.browserOther}`);

// ── Web fixture: static dist + well-known + Streams proxy with test gates ────
const gates = { swallowRpcResponses: false, holdSessionDocReads: false };
const heldStreams = [];
const releaseHeldStreams = () => {
  for (const entry of heldStreams.splice(0)) entry.release();
};
// The browser talks to webOrigin; the CLI talks to cliOrigin. Both proxy the
// same Streams server, so they share one workspace while keeping separate
// HTTP connection pools — the offline and hold gates can then cut or stall ONLY
// the browser's sockets without touching the execution end's.
const ossConfigFor = (origin) => JSON.stringify({
  version: 1,
  controlOrigin: origin,
  workspace: { id: 'lw_local', slug: 'local', name: 'WF Msg Delivery' },
  user: { id: 'local:owner', name: 'WF Owner' },
  ntfy: { baseUrl: 'https://127.0.0.1:1', topic: 'wf-msg-delivery' },
  downloads: {
    pageUrl: 'https://127.0.0.1/1/',
    macArm64Url: 'https://127.0.0.1/1/LodyOSS.dmg',
    windowsX64Url: 'https://127.0.0.1/1/LodyOSS.exe',
  },
  releaseManifestUrl: 'https://127.0.0.1/1/release.json',
});
const socketsByPort = new Map();
// Sockets currently serving session-room doc reads. The resend-lost scenario
// cuts exactly these (not the control/meta rooms) so the phone's session-doc
// stream cannot keep pushing status updates while everything else stays up.
const sessionRoomSockets = new Set();
const trackSockets = (server) => {
  const port = server.address().port;
  server.on('connection', (socket) => {
    let set = socketsByPort.get(port);
    if (!set) { set = new Set(); socketsByPort.set(port, set); }
    set.add(socket);
    socket.once('close', () => set.delete(socket));
  });
};
const browserOriginPorts = () => [ports.web, ports.browserRpcRes, ports.browserSession, ports.browserOther];
const cutBrowserStreams = () => {
  let cut = 0;
  for (const port of browserOriginPorts()) {
    for (const socket of socketsByPort.get(port) ?? []) { socket.destroy(); cut++; }
  }
  return cut;
};
const trackSessionRoomSocket = (req, pathname) => {
  if (req.socket.localPort !== ports.cli && pathname.includes(':s:')) {
    sessionRoomSockets.add(req.socket);
    req.socket.once('close', () => sessionRoomSockets.delete(req.socket));
  }
};
const cutSessionRoomSockets = () => {
  const cut = [...sessionRoomSockets];
  for (const socket of cut) socket.destroy();
  return cut.length;
};

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};
const boardJson = JSON.stringify({ wfBoard: { at: 0, cards: [], holds: [] } });

const proxyEvent = (event, extra = {}) =>
  proxyLog.write(JSON.stringify({ ts: new Date().toISOString(), event, ...extra }) + '\n');

const proxyToStreams = (req, res, corsHeaders) => {
  const upstream = http.request(
    { host: '127.0.0.1', port: ports.streams, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${ports.streams}` } },
    (incoming) => {
      res.writeHead(incoming.statusCode ?? 502, { ...incoming.headers, ...corsHeaders });
      incoming.pipe(res);
    }
  );
  upstream.on('error', (error) => {
    if (!res.headersSent) res.writeHead(502, corsHeaders);
    if (!res.writableEnded) res.end(String(error.code ?? error.message));
  });
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
};

const holdUpstream = (req, res, corsHeaders) => {
  const upstream = http.request(
    { host: '127.0.0.1', port: ports.streams, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${ports.streams}` } },
    (incoming) => {
      const buffered = [];
      let released = false;
      incoming.on('data', (chunk) => { if (!released) buffered.push(chunk); });
      const entry = {
        release: () => {
          if (released || res.writableEnded) return;
          released = true;
          res.writeHead(incoming.statusCode ?? 200, { ...incoming.headers, ...corsHeaders });
          for (const chunk of buffered.splice(0)) res.write(chunk);
          incoming.pipe(res);
        },
      };
      heldStreams.push(entry);
      incoming.on('end', () => entry.release());
      incoming.on('error', () => { if (!res.headersSent) res.writeHead(502, corsHeaders); if (!res.writableEnded) res.end(); });
    }
  );
  upstream.on('error', () => { if (!res.headersSent) res.writeHead(502, corsHeaders); if (!res.writableEnded) res.end('upstream error'); });
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
};

const handleStreams = (req, res, corsHeaders, pathname) => {
  const localPort = req.socket.localPort;
  trackSessionRoomSocket(req, pathname);
  const startedAtMs = Date.now();
  proxyEvent('ds_request', { method: req.method, path: pathname, port: localPort });
  res.once('finish', () => proxyEvent('ds_done', { method: req.method, path: pathname, port: localPort, status: res.statusCode, durationMs: Date.now() - startedAtMs }));
  res.once('close', () => {
    if (!res.writableFinished) proxyEvent('ds_aborted', { method: req.method, path: pathname, port: localPort, durationMs: Date.now() - startedAtMs });
  });
  if (
    gates.swallowRpcResponses &&
    req.method !== 'GET' &&
    req.method !== 'HEAD' &&
    pathname.includes(':rpc:res:')
  ) {
    proxyEvent('rpc_response_swallowed', { path: pathname });
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json', ...corsHeaders });
    return res.end('{}');
  }
  // Hold every browser-side doc read that is not an RPC room, on every origin
  // port (the phone reconnects across the split ports; a single-port hold leaks
  // through a new connection). The execution end's own port is never held.
  if (
    gates.holdSessionDocReads &&
    (req.method === 'GET' || req.method === 'HEAD') &&
    localPort !== ports.cli &&
    !pathname.includes(':rpc:')
  ) {
    proxyEvent('session_doc_read_held', { path: pathname, port: localPort });
    return holdUpstream(req, res, corsHeaders);
  }
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    if (pathname.includes(':rpc:req:') && body.length) {
      const bodyText = body.toString('utf8');
      if (bodyText.includes('session/dispatch-turn')) proxyEvent('dispatch_turn_request', { path: pathname, bytes: body.length });
      if (bodyText.includes('"session/steer"')) proxyEvent('steer_request', { path: pathname, bytes: body.length });
    }
    if (pathname.includes(':rpc:res:') && req.method !== 'GET' && req.method !== 'HEAD') {
      proxyEvent('rpc_response_append', { path: pathname, bytes: body.length, snippet: body.subarray(0, 400).toString('utf8') });
    }
    const upstream = http.request(
      { host: '127.0.0.1', port: ports.streams, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${ports.streams}` } },
      (incoming) => {
        res.writeHead(incoming.statusCode ?? 502, { ...incoming.headers, ...corsHeaders });
        incoming.pipe(res);
      }
    );
    upstream.on('error', (error) => {
      if (!res.headersSent) res.writeHead(502, corsHeaders);
      if (!res.writableEnded) res.end(String(error.code ?? error.message));
    });
    res.on('close', () => upstream.destroy());
    upstream.end(body);
  });
};

const webHandler = async (req, res) => {
  const url = new URL(req.url, webOrigin);
  const pathname = decodeURIComponent(url.pathname);
  const requestOrigin = req.headers.origin;
  const corsHeaders = {
    'access-control-allow-origin': requestOrigin || webOrigin,
    'access-control-allow-credentials': 'true',
    ...(requestOrigin ? { vary: 'Origin' } : {}),
  };
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      ...corsHeaders,
      'access-control-allow-methods': 'GET,HEAD,PUT,POST,DELETE,OPTIONS',
      'access-control-allow-headers': req.headers['access-control-request-headers'] ?? 'authorization,content-type',
      'access-control-max-age': '86400',
    });
    return res.end();
  }
  if (pathname.startsWith('/ds/')) return handleStreams(req, res, corsHeaders, pathname);
  if (pathname === '/.well-known/lody-oss.json') {
    const localOrigin = `http://127.0.0.1:${req.socket.localPort}`;
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...corsHeaders });
    return res.end(ossConfigFor(localOrigin));
  }
  if (pathname === '/.well-known/lody-board.json') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...corsHeaders });
    return res.end(boardJson);
  }
  if (pathname === '/session/status' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...corsHeaders });
    return res.end('ok');
  }
  if (pathname === '/test-runtime-artifacts' || pathname.startsWith('/test-runtime-artifacts/')) {
    res.writeHead(404, corsHeaders);
    return res.end('not found');
  }
  let file = path.resolve(dist, '.' + pathname);
  if (file !== dist && !file.startsWith(dist + path.sep)) {
    res.writeHead(403);
    return res.end('forbidden');
  }
  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile()) throw new Error('not a file');
  } catch {
    file = path.join(dist, 'index.html');
  }
  try {
    const body = await fsp.readFile(file);
    res.writeHead(200, { 'content-type': mimeTypes[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store', ...corsHeaders });
    return res.end(body);
  } catch {
    res.writeHead(404);
    return res.end('not found');
  }
};

const webServers = [];
for (const port of [ports.web, ports.browserRpcRes, ports.browserSession, ports.browserOther, ports.cli]) {
  const server = http.createServer((req, res) => { void webHandler(req, res); });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  trackSockets(server);
  webServers.push(server);
}
console.log(`[web] serving ${dist} on ${webOrigin} (browser) and ${cliOrigin} (execution end)`);

// ── Processes ────────────────────────────────────────────────────────────────
const children = [];
const spawnTracked = (name, command, args, options) => {
  const child = spawn(command, args, options);
  children.push({ name, child });
  return child;
};

const loro = spawnTracked('streams', loroBin, [
  'dev', '--db-path', path.join(dirs.runtime, 'streams.sqlite'), '--host', '127.0.0.1', '--port', String(ports.streams), '--protocol', 'http1',
], { stdio: ['ignore', 'pipe', 'pipe'] });
loro.stdout.on('data', (chunk) => loroLog.write(chunk));
loro.stderr.on('data', (chunk) => loroLog.write(chunk));
{
  const probe = `wf-probe-${runId}`;
  const deadlineAt = Date.now() + 15000;
  for (;;) {
    try {
      const bucket = await fetch(`http://127.0.0.1:${ports.streams}/ds/lody`, { method: 'PUT' });
      if (bucket.ok) {
        const stream = await fetch(`http://127.0.0.1:${ports.streams}/ds/lody/${probe}`, { method: 'PUT' });
        if (stream.ok) break;
      }
    } catch {}
    if (Date.now() > deadlineAt) await failFast('Streams server did not start');
    await sleep(200);
  }
}
console.log('[streams] up');

const machineName = 'WF msg delivery check';
const cliEnv = () => ({
  PATH: process.env.PATH,
  HOME: homeDir,
  TMPDIR: tmpDir,
  LODY_DATA_DIR: dataDir,
  LODY_PLATFORM: 'self-hosted',
  LODY_OSS_CONTROL_URL: cliOrigin,
  LODY_OSS_UPDATE_URL: cliOrigin,
  LODY_RUNTIME_BASE_URL: `${webOrigin}/test-runtime-artifacts`,
  LODY_MSG_DELIVERY_LEASE_PORT: String(ports.lease),
  NO_PROXY: '127.0.0.1,localhost',
  no_proxy: '127.0.0.1,localhost',
});

const startCli = async () => {
  const child = spawnTracked('cli', process.execPath, ['--import', leaseShimPath, cliEntry, 'start', '--machine-name', machineName], {
    env: cliEnv(), cwd: homeDir, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let buffer = '';
  const cliStartupNotes = [];
  const seen = new Set();
  const note = (line) => { if (!seen.has(line)) { seen.add(line); cliStartupNotes.push(line); } };
  child.cliStartupNotes = cliStartupNotes;
  child.stdout.on('data', (chunk) => {
    cliLog.write(chunk);
    buffer += chunk.toString('utf8');
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (line.includes('workspace=lw_local')) note('workspace=lw_local');
      if (line.includes(`Self-hosted agent service is ready at ${cliOrigin}`)) note(`ready@${cliOrigin}`);
      if (line.includes('Cannot start')) note('Cannot start');
      if (line.includes('listening on request stream')) note('listening on request stream');
    }
  });
  child.stderr.on('data', (chunk) => cliLog.write(chunk));
  const deadlineAt = Date.now() + 45000;
  for (;;) {
    if (cliStartupNotes.includes(`ready@${cliOrigin}`) && cliStartupNotes.includes('workspace=lw_local')) break;
    if (cliStartupNotes.includes('Cannot start')) await failFast('CLI refused to start (host lease conflict?)');
    if (Date.now() > deadlineAt) await failFast(`CLI did not become ready; notes=${JSON.stringify(cliStartupNotes)}`);
    const exitCode = child.exitCode;
    if (exitCode !== null) await failFast(`CLI exited early with code ${exitCode}`);
    await sleep(250);
  }
  console.log(`[cli] ready pid=${child.pid} notes=${JSON.stringify(cliStartupNotes)}`);
  return child;
};
let cliChild = await startCli();

const runCli = (args, { timeoutMs = 60000 } = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', leaseShimPath, cliEntry, ...args], {
      env: cliEnv(), cwd: homeDir, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`runCli timed out: ${args.join(' ')}`)); }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`runCli failed (${code}): ${args.join(' ')}\n${stdout}\n${stderr}`));
    });
  });

const parseJsonLine = (text, marker = '"ok"') => {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('{') && trimmed.includes(marker)) {
      try { return JSON.parse(trimmed); } catch {}
    }
  }
  return null;
};

const agentNameRequest = 'WF Msg Request';
const agentNamePrompt = 'WF Msg Prompt';
for (const [agentName, channel] of [[agentNameRequest, 'request'], [agentNamePrompt, 'prompt']]) {
  const output = await runCli([
    'agent-config', 'create', '--machine', machineName,
    '--agent-type', `wf-msg-${channel}`,
    '--name', agentName,
    '--command', process.execPath,
    '--arg', fakeAgentPath,
    '--arg', channel,
    '--arg', path.join(dirs.agent, `${channel}.jsonl`),
    '--arg', dirs.control,
    '--json',
  ]);
  const parsed = parseJsonLine(output.stdout);
  if (!parsed?.ok) await failFast(`agent-config create failed for ${agentName}: ${output.stdout}\n${output.stderr}`);
  console.log(`[agent] registered ${agentName} (${channel} channel)`);
}

const seedSession = async (agentName, label) => {
  const output = await runCli([
    'session', 'create', '--machine', machineName,
    '--agent-config', agentName,
    '--title', `wf msg ${label} ${runId}`,
    '--prompt', `WF seed ${label} ${runId}`,
    '--wait', '--timeout', '90', '--json',
  ], { timeoutMs: 120000 });
  const parsed = parseJsonLine(output.stdout);
  if (!parsed?.ok || !parsed.sessionId) await failFast(`session create failed for ${label}: ${output.stdout}\n${output.stderr}`);
  console.log(`[session] ${label} ${parsed.sessionId}`);
  return parsed.sessionId;
};

const sessionIds = {
  s1: await seedSession(agentNameRequest, 's1'),
  s2Request: await seedSession(agentNameRequest, 's2request'),
  s2Prompt: await seedSession(agentNamePrompt, 's2prompt'),
  s3: await seedSession(agentNameRequest, 's3'),
  s4: await seedSession(agentNameRequest, 's4'),
  s5: await seedSession(agentNameRequest, 's5'),
};

// apps/cli/src/session/session-execution-helpers.ts appends this reminder to a
// session-creation prompt; dispatched follow-up messages are plain.
const LODY_FIRST_PROMPT_SUFFIX =
  '\n\nUse the available Lody MCP tools when relevant; rely on their tool descriptions for complete, current capabilities and usage guidance.';

// ── Receipt log helpers (primary evidence) ──────────────────────────────────
const readAgentRecords = (channel) => {
  try {
    return fs.readFileSync(path.join(dirs.agent, `${channel}.jsonl`), 'utf8').split('\n').filter(Boolean).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch { return []; }
};
const agentRecordsMatching = (channel, predicate) => readAgentRecords(channel).filter(predicate);
const countPromptRecords = (channel, text, { events = ['session/prompt'], steerOnly = false } = {}) =>
  agentRecordsMatching(channel, (record) =>
    events.includes(record.event) &&
    record.text === text &&
    (steerOnly ? record.steerId != null : true));
const readProxyEvents = () => {
  try {
    return fs.readFileSync(logFile('proxy-events.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch { return []; }
};

// ── Browser ─────────────────────────────────────────────────────────────────
const requireFromComponents = createRequire(path.join(root, 'packages', 'components', 'package.json'));
const { chromium } = requireFromComponents('@playwright/test');
const consoleLog = fs.createWriteStream(logFile('browser-console.log'), { flags: 'a' });
const browser = await chromium.launch({
  headless: true,
  // The development sandbox cannot spawn normal Chromium processes; the flow
  // executor runs the same script without this flag.
  ...(process.env.LODY_MSG_DELIVERY_SINGLE_PROCESS === '1' ? { args: ['--single-process'] } : {}),
});

let browserOffline = false;
// The app holds six long-lived SSE reads at once (meta x2, machine flock,
// workspace, presence, task index, plus the session doc once a session opens).
// Chromium allows six HTTP/1.1 connections per origin, so without help the
// machine-RPC response read queues behind them forever and every dispatch
// confirmation times out. Spread the reads across loopback origins by stream
// name — the rewrite is invisible to the page and SSE pushes flow through it —
// and route writes through Playwright's own fetch so they never wait on a
// browser socket at all.
const streamIdOf = (pathname) => pathname.split('/')[3] ?? '';
const attachRouting = (page) =>
  page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (browserOffline || url.origin !== webOrigin) return route.abort();
    if (!url.pathname.startsWith('/ds/')) return route.continue();
    const decoded = decodeURIComponent(url.pathname);
    if (request.method() === 'GET' || request.method() === 'HEAD') {
      const streamId = streamIdOf(decoded);
      const port = streamId.includes(':rpc:res:')
        ? ports.browserRpcRes
        : streamId.startsWith('lw_local:s:')
          ? ports.browserSession
          : streamId === 'lw_local:meta'
            ? ports.web
            : ports.browserOther;
      if (port === ports.web) return route.continue();
      url.port = String(port);
      return route.continue({ url: url.toString() });
    }
    try {
      const response = await route.fetch({ timeout: 30000 });
      return route.fulfill({ response });
    } catch {
      return route.abort();
    }
  });

const newPhonePage = async () => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 1,
    isMobile: true,
    hasTouch: true,
    locale: 'zh-CN',
    serviceWorkers: 'block',
  });
  const page = await context.newPage();
  await page.addInitScript(() => {
    localStorage.setItem('lody-language', 'zh_CN');
    // Timestamp every SSE body chunk the page receives, so the check can tell
    // a transport stall (no chunks) from an application-side processing bug.
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const response = await originalFetch(...args);
      if (!String(args[0]).includes('/ds/') || !(response.headers.get('content-type') ?? '').includes('text/event-stream')) {
        return response;
      }
      const label = String(args[0]).slice(-72);
      const reader = response.body.getReader();
      const stream = new ReadableStream({
        start(controller) {
          (async () => {
            try {
              for (;;) {
                const { done, value } = await reader.read();
                if (done) { controller.close(); return; }
                console.info(`[wf-sse-chunk] ${new Date().toISOString()} ${label} bytes=${value.length}`);
                controller.enqueue(value);
              }
            } catch (error) {
              controller.error(error);
            }
          })();
        },
        cancel(reason) { return reader.cancel(reason); },
      });
      return new Response(stream, { status: response.status, headers: response.headers });
    };
  });
  page.on('pageerror', (error) => console.log(`[pageerror] ${error.message}`));
  page.on('console', (message) => {
    consoleLog.write(`[${message.type()}] ${message.text()}\n`);
  });
  page.on('response', (response) => {
    const url = new URL(response.url());
    if (url.pathname.startsWith('/ds/')) {
      consoleLog.write(`[response] ${response.status()} ${response.request().method()} ${url.pathname.slice(0, 90)} ${response.headers()['content-type'] ?? ''}\n`);
    }
  });
  await attachRouting(page);
  return page;
};

const shot = async (page, name) => {
  try {
    await page.screenshot({ path: path.join(dirs.shots, `${name}.png`), timeout: 15000 });
    console.log(`[shot] ${name}.png`);
  } catch (error) {
    console.log(`[shot-fail] ${name}: ${error.message}`);
  }
};

const composerOf = (page) =>
  page.getByRole('combobox', { name: 'Message' }).or(page.locator('textarea:visible, [contenteditable="true"]:visible').last());
const sendButtonOf = (page) => page.getByRole('button', { name: /^(发送|Send)$/ });

const openSession = async (page, sessionId, { timeoutMs = 45000 } = {}) => {
  await page.goto(`${webOrigin}/local/sessions/${sessionId}`, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
  await composerOf(page).waitFor({ state: 'visible', timeout: timeoutMs });
};
const sendMessage = async (page, text) => {
  await composerOf(page).fill(text, { timeout: 15000 });
  await sendButtonOf(page).click({ timeout: 15000 });
  return Date.now();
};
const findTurnId = (page, text) =>
  page.evaluate((needle) => {
    const rows = [...document.querySelectorAll('[data-session-turn-id][data-session-turn-role="user"]')];
    const matches = rows.filter(
      (item) =>
        (item.textContent ?? '').trim() === needle ||
        [...item.querySelectorAll('*')].some((el) => (el.textContent ?? '').trim() === needle)
    );
    // Transient mirror rows (queue previews) can carry numeric turn ids; the
    // durable history entry id is always a UUID.
    const row = matches.find((item) => (item.getAttribute('data-session-turn-id') ?? '').includes('-')) ?? matches[0];
    if (!row) return null;
    return row.getAttribute('data-session-turn-id');
  }, text);
const waitDeliveredByText = async (page, text, timeoutMs) =>
  (async () => {
    await waitUntil(
      async () =>
        await page.evaluate(
          (needle) =>
            [...document.querySelectorAll('[data-session-turn-id][data-session-turn-role="user"]')]
              .filter((item) => (item.getAttribute('data-session-turn-id') ?? '').includes('-'))
              .some(
              (item) =>
                (item.textContent ?? '').trim() === needle &&
                Boolean(
                    (item
                      .closest('div[class*="group/usermsg"]')
                      ?.querySelector('[title="已送达"]') ?? { getClientRects: () => [] }
                    ).getClientRects().length > 0
                )
            ),
          text
        ),
      timeoutMs,
      `delivered check for ${text}`
    );
    return Date.now();
  })();
const waitAgentRecord = async (channel, predicate, timeoutMs, label) => {
  const startedAt = Date.now();
  for (;;) {
    const records = agentRecordsMatching(channel, predicate);
    if (records.length > 0) return { records, waitedMs: Date.now() - startedAt };
    if (Date.now() - startedAt > timeoutMs) throw new Error(`agent receipt timeout: ${label}`);
    await sleep(50);
  }
};
const waitUntil = async (predicate, timeoutMs, label, intervalMs = 150) => {
  const startedAt = Date.now();
  for (;;) {
    if (await predicate()) return Date.now() - startedAt;
    if (Date.now() - startedAt > timeoutMs) throw new Error(`timeout: ${label}`);
    await sleep(intervalMs);
  }
};
const armDeliveredTimer = (page, marker) =>
  page.evaluate((needle) => {
    window.__wfMarker = needle;
    window.__wfDeliveredAt = null;
    const observer = new MutationObserver(() => {
      if (window.__wfDeliveredAt) return;
      // Only durable history rows count: queue-preview mirror rows carry
      // numeric ids and can briefly show an unrelated delivered mark.
      const rows = [...document.querySelectorAll('[data-session-turn-id][data-session-turn-role="user"]')]
        .filter((item) => (item.getAttribute('data-session-turn-id') ?? '').includes('-'));
      const row = rows.find(
        (item) =>
          (item.textContent ?? '').includes(window.__wfMarker) &&
          (item
            .closest('div[class*="group/usermsg"]')
            ?.querySelector('[title="已送达"]') ?? { getClientRects: () => [] }
          ).getClientRects().length > 0
      );
      if (row) {
        window.__wfDeliveredAt = Date.now();
        window.__wfDeliveredRowId = row.getAttribute('data-session-turn-id');
        window.__wfDeliveredRowText = (row.textContent ?? '').slice(0, 80);
        const deliveredGroup = row.closest('div[class*="group/usermsg"]');
        window.__wfDeliveredGroupHtml = deliveredGroup
          ? deliveredGroup.outerHTML.slice(0, 3000)
          : null;
        try {
          const fiberKey = Object.keys(row).find((key) => key.startsWith('__reactFiber$'));
          let fiber = fiberKey ? row[fiberKey] : null;
          for (let depth = 0; fiber && depth < 25; depth += 1) {
            const message = fiber.memoizedProps?.message ?? fiber.pendingProps?.message;
            if (message && typeof message === 'object' && 'status' in message) {
              window.__wfDeliveredEntryState = {
                status: message.status ?? null,
                read: message.read ?? null,
                finished: message.finished ?? null,
                id: message.id ?? null,
              };
              break;
            }
            fiber = fiber.return;
          }
        } catch (error) {
          window.__wfDeliveredEntryState = { error: String(error) };
        }
        observer.disconnect();
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['title'] });
  }, marker);
const readDeliveredTime = (page) => page.evaluate(() => window.__wfDeliveredAt ?? null);
const armIntermediateTimer = (page) =>
  page.evaluate(() => {
    const title = '执行端已收下，正在交给 agent。';
    window.__wfIntermediateAt = null;
    const observer = new MutationObserver(() => {
      if (window.__wfIntermediateAt) return;
      if (document.querySelector(`[title="${title}"]`)) {
        window.__wfIntermediateAt = Date.now();
        observer.disconnect();
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
const readIntermediateTime = (page) => page.evaluate(() => window.__wfIntermediateAt ?? null);

// The failure line is a <span role="status"> inside the failed message row,
// but the merged release added a mobile sync pill that also carries
// role="status" (「同步中…」/「已是最新」) later in the DOM. Scope the read to
// the status element that actually reports the send failure.
const readFailureStatusText = (page) =>
  page.locator('[role="status"]').filter({ hasText: '没发出去' }).last().innerText();

// Visible-leaf text scan. Playwright's getByText matches ancestors too, and
// '.last()' can land on a hidden portal copy of a status string and hang even
// though the visible one is on screen, so the checks below scan leaf elements
// that actually paint.
const visibleLeafTextCount = (page, text) =>
  page.evaluate(
    (needle) =>
      [...document.querySelectorAll('body *')].filter(
        (el) =>
          el.children.length === 0 &&
          (el.textContent ?? '').includes(needle) &&
          el.getClientRects().length > 0
      ).length,
    text
  );
const waitForVisibleText = async (page, text, timeoutMs, label) =>
  waitUntil(async () => (await visibleLeafTextCount(page, text)) > 0, timeoutMs, label);

const setPhoneOffline = async (page, offline) => {
  browserOffline = offline;
  if (offline) {
    const cut = cutBrowserStreams();
    await page.context().setOffline(true);
    console.log(`[network] phone offline (cut ${cut} stream sockets)`);
  } else {
    await page.context().setOffline(false);
    console.log('[network] phone online');
  }
};

// ── Scenario bookkeeping ────────────────────────────────────────────────────
const scenarioResults = [];
const dumpDiagnostics = async (name) => {
  const dump = { name, at: iso(Date.now()), url: null, rows: [], localStorage: {} };
  try {
    dump.url = page.url();
    dump.rows = await page.evaluate(() =>
      [...document.querySelectorAll('[data-session-turn-id]')]
        .filter((row) => (row.getAttribute('data-session-turn-id') ?? '').includes('-'))
        .map((row) => ({
          id: row.getAttribute('data-session-turn-id'),
          role: row.getAttribute('data-session-turn-role'),
          text: (row.textContent ?? '').slice(0, 400),
          delivered: Boolean(
            row.closest('div[class*="group/usermsg"]')?.querySelector('[title="已送达"]')
          ),
        }))
    );
    dump.localStorage = await page.evaluate(() => ({
      sendFailures: localStorage.getItem('lody-session-send-failures'),
      drafts: (localStorage.getItem('lody-session-chat-drafts') ?? '').slice(0, 400),
    }));
  } catch (error) {
    dump.error = String(error);
  }
  await fsp.writeFile(path.join(dirs.logs, `failure-${name}.json`), JSON.stringify(dump, null, 2));
  await shot(page, `failure-${name}`);
  console.log(`[diag] dumped failure-${name}.json + shot`);
};
const scenario = async (name, body) => {
  const result = { name, pass: false, sentText: null, receivedText: null, copies: null, uiDeliveredAt: null, cliAcceptedAt: null, agentReceivedAt: null, details: {}, evidence: [] };
  const startedAt = Date.now();
  try {
    await body(result);
    result.pass = true;
  } catch (error) {
    result.pass = false;
    result.error = String(error?.stack ?? error);
    console.log(`[scenario:${name}] FAIL ${result.error}`);
    await dumpDiagnostics(name).catch(() => {});
  } finally {
    // One scenario must never poison the next: undo every network gate, restore
    // the phone to online, and bring the execution end back if a scenario
    // stopped it on its failure path.
    gates.swallowRpcResponses = false;
    gates.holdSessionDocReads = false;
    releaseHeldStreams();
    if (browserOffline) await setPhoneOffline(page, false).catch(() => {});
    if (cliChild?.exitCode !== null && cliChild?.exitCode !== undefined) {
      try { cliChild = await startCli(); } catch (error) {
        console.log(`[scenario:${name}] CLI restart after failure failed: ${error}`);
      }
    }
  }
  result.durationMs = Date.now() - startedAt;
  scenarioResults.push(result);
  console.log(`[scenario:${name}] ${result.pass ? 'PASS' : 'FAIL'} (${result.durationMs}ms)`);
};

const page = await newPhonePage();

// Transport probe: an SSE read opened by the page on a split port must receive
// an append made from the execution-end side within a few seconds. This runs
// before every scenario set so a transport stall is caught as itself, not as a
// confusing scenario failure.
const transportProbe = async () => {
  const probeStream = `wf-transport-probe-${runId}-${Date.now().toString(36)}`;
  await fetch(`${cliOrigin}/ds/lody`, { method: 'PUT' });
  await fetch(`${cliOrigin}/ds/lody/${probeStream}`, { method: 'PUT' });
  await page.goto(`${webOrigin}/`, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  await page.evaluate(async (stream) => {
    await fetch(`/ds/lody/${stream}`, { method: 'PUT' });
    window.__wfProbeChunkCount = 0;
    const response = await fetch(`/ds/lody/${stream}?offset=now&live=sse`);
    const reader = response.body.getReader();
    (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        window.__wfProbeChunkCount++;
        window.__wfProbeLastChunkAt = Date.now();
      }
    })();
  }, probeStream);
  const baselineChunks = await page.evaluate(() => window.__wfProbeChunkCount);
  await sleep(300);
  const sentAt = Date.now();
  await fetch(`${cliOrigin}/ds/lody/${probeStream}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: `probe-payload-${sentAt}`,
  });
  const startedAt = Date.now();
  for (;;) {
    const state = await page.evaluate(() => ({ count: window.__wfProbeChunkCount, at: window.__wfProbeLastChunkAt ?? null }));
    // SSE bodies arrive base64-encoded, so count chunks rather than match text.
    if (state.count > baselineChunks && state.at) return state.at - sentAt;
    if (Date.now() - startedAt > 12000) throw new Error('transport probe: SSE push from the execution-end origin did not reach the page within 12s');
    await sleep(100);
  }
};
const probeLatencyMs = await transportProbe();
console.log(`[transport] SSE push latency ${probeLatencyMs}ms`);

// 1) Normal send: exactly one receiver record, text identical, and the
// delivered check never appears before the agent's receipt exists.
await scenario('normal-send', async (result) => {
  await openSession(page, sessionIds.s1);
  const text = `WFMSG1 ${runId}`;
  result.sentText = text;
  await armDeliveredTimer(page, text);
  await armIntermediateTimer(page);
  const sentAt = await sendMessage(page, text);
  const receipt = await waitAgentRecord('request', (record) => record.event === 'session/prompt' && (record.text ?? '').startsWith(text), 30000, 'normal send receipt');
  result.agentReceivedAt = receipt.records[0].ts;
  result.receivedText = receipt.records[0].text;
  const receivedForm = receipt.records[0].text === text ? 'exact' : receipt.records[0].text === text + LODY_FIRST_PROMPT_SUFFIX ? 'suffixed' : 'mismatch';
  if (receivedForm === 'mismatch') {
    throw new Error(`received text does not match the sent text (with or without the fixed first-prompt suffix): ${JSON.stringify(receipt.records[0].text)}`);
  }
  try {
    await waitUntil(async () => Boolean(await readDeliveredTime(page)), 30000, 'delivered check');
  } catch (error) {
    await shot(page, '01-normal-delivered-TIMEOUT');
    throw error;
  }
  result.uiDeliveredAt = iso(await readDeliveredTime(page));
  result.details.deliveredRowId = await page.evaluate(() => window.__wfDeliveredRowId ?? null);
  const intermediateSeenAt = await readIntermediateTime(page);
  result.details.intermediateSeenAt = intermediateSeenAt ? iso(intermediateSeenAt) : null;
  // The dispatch-turn ACK means "the executor stashed the turn": between the
  // ACK and the synced processing status the bubble must show the honest
  // intermediate state, never the delivered checkmark and never a failure.
  if (!intermediateSeenAt) {
    throw new Error('executor-accepted intermediate state was never rendered');
  }
  if (intermediateSeenAt > Date.parse(result.uiDeliveredAt)) {
    throw new Error(
      `intermediate state (${iso(intermediateSeenAt)}) appeared after the checkmark (${result.uiDeliveredAt})`
    );
  }
  result.details.replyVisibleAt = await page
    .getByText(`Completed ${text}`, { exact: false })
    .first()
    .isVisible()
    .then((visible) => (visible ? iso(Date.now()) : 'not-visible'))
    .catch(() => 'unknown');
  await shot(page, '01-normal-delivered');
  const agentReceiptMs = Date.parse(result.agentReceivedAt);
  if (agentReceiptMs > Date.parse(result.uiDeliveredAt)) {
    throw new Error(`checkmark (${result.uiDeliveredAt}) appeared before the agent receipt (${result.agentReceivedAt})`);
  }
  result.details.checkmarkAfterReceiptMs = Date.parse(result.uiDeliveredAt) - agentReceiptMs;
  await sleep(2500);
  const copies = countPromptRecords('request', receipt.records[0].text).length;
  result.copies = copies;
  if (copies !== 1) throw new Error(`expected exactly 1 receiver record, found ${copies}`);
  const bubbles = await page.getByText(text, { exact: true }).count();
  if (bubbles !== 1) throw new Error(`expected exactly 1 bubble, found ${bubbles}`);
  const turnId = await findTurnId(page, text);
  const dispatchResponses = readProxyEvents().filter(
    (event) => event.event === 'rpc_response_append' && (event.snippet ?? '').includes(turnId ?? '\u0000')
  );
  result.cliAcceptedAt = dispatchResponses.at(-1)?.ts ?? null;
  result.evidence = ['logs/cli.log', 'logs/proxy-events.jsonl', 'agent/request.jsonl', 'shots/01-normal-delivered.png'];
  result.details = {
    ...result.details,
    turnId,
    sentAtMs: iso(sentAt),
    receivedForm,
    dispatchResponses: dispatchResponses.length,
  };
});

// 2) Steer while the agent is mid-step: delivered through the steer channel
// while the previous prompt is still outstanding, for both transports.
for (const [label, channel, agentName, sessionId] of [
  ['steer-request-channel', 'request', agentNameRequest, sessionIds.s2Request],
  ['steer-prompt-channel', 'prompt', agentNamePrompt, sessionIds.s2Prompt],
]) {
  await scenario(label, async (result) => {
    await openSession(page, sessionId);
    const holdTag = `${runId}-hold-${channel}`;
    const steerTag = `${runId}-steer-${channel}`;
    const holdText = `WFHOLD ${holdTag}`;
    const steerText = `WFSTEER ${steerTag}`;
    await sendMessage(page, holdText);
    const holdReceipt = await waitAgentRecord(channel, (record) => record.event === 'session/prompt' && (record.text ?? '').startsWith(holdText), 30000, 'hold prompt receipt');
    result.details.holdAgentReceivedAt = holdReceipt.records[0].ts;
    // The agent is now stuck inside an unfinished tool step (it emitted the
    // tool_call and will not answer until release-<tag> appears). On mobile the
    // streamed tool step collapses into the turn's activity group, so the
    // visible proof that the turn is mid-step is the running indicator.
    await page.getByText('探索中', { exact: true }).first().waitFor({ state: 'visible', timeout: 30000 });
    result.details.holdToolCallTextCount = await page
      .getByText(`Holding ${holdTag}`, { exact: false })
      .count();
    await shot(page, `02-${channel}-hold-running`);
    const steerRadio = page.getByRole('radio', { name: '引导', exact: true });
    await steerRadio.waitFor({ state: 'visible', timeout: 20000 });
    await steerRadio.click({ timeout: 10000 });
    result.sentText = steerText;
    await sendMessage(page, steerText);
    await page.getByText('引导中·将在当前步骤结束后送达', { exact: true }).first().waitFor({ state: 'visible', timeout: 15000 });
    await shot(page, `02-${channel}-steer-pending`);
    const queuedCount = await page.getByText(/接下来.*待发送/).count();
    if (queuedCount !== 0) throw new Error(`steer entered the ordinary queue (queued text count ${queuedCount})`);
    const receipt = await waitAgentRecord(channel, (record) =>
      (channel === 'request' ? record.event === '_lody/session/steer' : record.event === 'session/prompt' && record.steerId != null) &&
      (record.text ?? '').startsWith(steerText), 30000, 'steer receipt');
    result.agentReceivedAt = receipt.records[0].ts;
    result.receivedText = receipt.records[0].text;
    if (receipt.records[0].prevPending !== true) {
      throw new Error(`steer arrived after the previous prompt returned (prevPending=false); channel=${channel}`);
    }
    if (channel === 'request' && receipt.records[0].event !== '_lody/session/steer') {
      throw new Error(`request-channel steer arrived as ${receipt.records[0].event}`);
    }
    if (channel === 'prompt' && receipt.records[0].steerId == null) {
      throw new Error('prompt-channel steer arrived without a steer marker');
    }
    await fsp.writeFile(path.join(dirs.control, `release-${steerTag}`), 'release\n');
    await waitUntil(async () => Boolean(await findTurnId(page, steerText)), 15000, 'steer bubble');
    const steerTurnId = await findTurnId(page, steerText);
    await page.getByText('引导中·将在当前步骤结束后送达', { exact: true }).waitFor({ state: 'hidden', timeout: 30000 });
    result.uiDeliveredAt = iso(await waitDeliveredByText(page, steerText, 30000));
    await shot(page, `02-${channel}-steer-delivered`);
    await fsp.writeFile(path.join(dirs.control, `release-${holdTag}`), 'release\n');
    await page.getByText(`Completed WFHOLD ${holdTag}`, { exact: false }).first().waitFor({ state: 'visible', timeout: 30000 });
    await sleep(3000);
    const copies = countPromptRecords(channel, receipt.records[0].text, { events: channel === 'request' ? ['_lody/session/steer'] : ['session/prompt'], steerOnly: channel === 'prompt' }).length;
    result.copies = copies;
    if (copies !== 1) throw new Error(`steer delivered ${copies} times, expected exactly 1`);
    result.evidence = [`agent/${channel}.jsonl`, 'logs/cli.log', `shots/02-${channel}-steer-pending.png`, `shots/02-${channel}-steer-delivered.png`];
    result.details = { ...result.details, holdTag, steerTag, steerTurnId };
  });
}

// 3) Undeliverable messages: dead execution end, offline phone, and a lost
// receipt. Visible failure with a reason, zero duplicates on resend.
await scenario('send-fail-cli-down', async (result) => {
  const text = `WFDEADA ${runId}`;
  result.sentText = text;
  await openSession(page, sessionIds.s3);
  const cliPid = cliChild.pid;
  cliChild.kill('SIGTERM');
  await new Promise((resolve) => cliChild.once('close', resolve));
  console.log(`[cli] stopped pid=${cliPid}`);
  await sleep(1500);
  await sendMessage(page, text);
  await waitForVisibleText(page, '没发出去', 25000, 'send failure visible');
  const statusText = await readFailureStatusText(page);
  await shot(page, '03a-cli-down-failed');
  const turnId = await findTurnId(page, text);
  if (!turnId) throw new Error('failed bubble has no turn id');
  result.details.turnId = turnId;
  const recordsBefore = agentRecordsMatching('request', (record) => (record.text ?? '').startsWith(text));
  if (recordsBefore.length !== 0) throw new Error(`agent already has ${recordsBefore.length} copies while the execution end was down`);
  if (!/没发出去/.test(statusText)) throw new Error(`failure status missing reason: ${statusText}`);
  result.details.failureStatus = statusText.trim();
  cliChild = await startCli();
  await sleep(2000);
  const retry = page.getByRole('button', { name: /^(重发|Retry)$/ }).last();
  await retry.waitFor({ state: 'visible', timeout: 20000 });
  let clicks = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    try { await retry.click({ timeout: 4000 }); clicks++; } catch { break; }
    await sleep(120);
  }
  result.details.resendClicks = clicks;
  result.uiDeliveredAt = iso(await waitDeliveredByText(page, text, 45000));
  await shot(page, '03a-cli-down-recovered');
  await sleep(2500);
  const records = agentRecordsMatching('request', (record) => (record.text ?? '').startsWith(text));
  result.copies = records.length;
  result.receivedText = records[0]?.text ?? null;
  result.agentReceivedAt = records[0]?.ts ?? null;
  if (records.length !== 1) throw new Error(`after triple resend expected exactly 1 copy, found ${records.length}`);
  if ((await visibleLeafTextCount(page, '没发出去')) > 0) throw new Error('failure marker still visible after recovery');
  const bubbles = await page.getByText(text, { exact: true }).count();
  if (bubbles !== 1) throw new Error(`expected exactly 1 bubble, found ${bubbles}`);
  result.evidence = ['logs/cli.log', 'agent/request.jsonl', 'shots/03a-cli-down-failed.png', 'shots/03a-cli-down-recovered.png'];
});

await scenario('send-fail-phone-offline', async (result) => {
  const text = `WFDEADB ${runId}`;
  result.sentText = text;
  await openSession(page, sessionIds.s3);
  await setPhoneOffline(page, true);
  await sendMessage(page, text);
  await waitForVisibleText(page, '没发出去', 25000, 'send failure visible');
  const statusText = await readFailureStatusText(page);
  await shot(page, '03b-offline-failed');
  const recordsBefore = agentRecordsMatching('request', (record) => (record.text ?? '').startsWith(text));
  if (recordsBefore.length !== 0) throw new Error(`agent received ${recordsBefore.length} copies while the phone was offline`);
  if (!/没发出去/.test(statusText)) throw new Error(`failure status missing reason: ${statusText}`);
  result.details.failureStatus = statusText.trim();
  const turnId = await findTurnId(page, text);
  if (!turnId) throw new Error('offline-failed bubble has no turn id');
  result.details.turnId = turnId;
  await setPhoneOffline(page, false);
  await sleep(2500);
  const retry = page.getByRole('button', { name: /^(重发|Retry)$/ }).last();
  if (await retry.count() > 0) {
    let clicks = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      try { await retry.click({ timeout: 4000 }); clicks++; } catch { break; }
      await sleep(120);
    }
    result.details.resendClicks = clicks;
  } else {
    result.details.autoRecoveredWithoutResend = true;
  }
  result.uiDeliveredAt = iso(await waitDeliveredByText(page, text, 45000));
  await shot(page, '03b-offline-recovered');
  await sleep(2500);
  const records = agentRecordsMatching('request', (record) => (record.text ?? '').startsWith(text));
  result.copies = records.length;
  result.receivedText = records[0]?.text ?? null;
  result.agentReceivedAt = records[0]?.ts ?? null;
  if (records.length !== 1) throw new Error(`after offline recovery + triple resend expected exactly 1 copy, found ${records.length}`);
  if ((await visibleLeafTextCount(page, '没发出去')) > 0) throw new Error('failure marker still visible after recovery');
  const bubbles = await page.getByText(text, { exact: true }).count();
  if (bubbles !== 1) throw new Error(`expected exactly 1 bubble, found ${bubbles}`);
  result.evidence = ['agent/request.jsonl', 'shots/03b-offline-failed.png', 'shots/03b-offline-recovered.png'];
});

await scenario('send-fail-receipt-lost', async (result) => {
  const text = `WFDEADC ${runId}`;
  result.sentText = text;
  await openSession(page, sessionIds.s3);
  gates.swallowRpcResponses = true;
  gates.holdSessionDocReads = true;
  try {
    await sendMessage(page, text);
    await waitUntil(async () => Boolean(await findTurnId(page, text)), 15000, 'receipt-lost bubble');
    const turnId = await findTurnId(page, text);
    result.details.turnId = turnId;
    const receipt = await waitAgentRecord('request', (record) => record.event === 'session/prompt' && (record.text ?? '').startsWith(text), 30000, 'receipt-lost prompt receipt');
    result.agentReceivedAt = receipt.records[0].ts;
    result.receivedText = receipt.records[0].text;
    let sawFailure = false;
    try {
      await waitForVisibleText(page, '没发出去', 22000, 'receipt-lost failure visible');
      sawFailure = true;
      result.details.failureStatus = (await readFailureStatusText(page)).trim();
      await shot(page, '03c-receipt-lost-failed');
    } catch {
      result.details.failureStatus = 'not shown before delivery';
    }
    result.details.sawFailure = sawFailure;
    result.details.storedFailuresAtCheck = await page
      .evaluate(() => localStorage.getItem('lody-session-send-failures'))
      .catch(() => null);
    gates.swallowRpcResponses = false;
    gates.holdSessionDocReads = false;
    releaseHeldStreams();
    result.uiDeliveredAt = iso(await waitDeliveredByText(page, text, 30000));
    if (sawFailure) {
      const retry = page.getByRole('button', { name: /^(重发|Retry)$/ }).last();
      if (await retry.count() > 0) {
        await retry.click({ timeout: 10000 }).catch(() => {});
      }
      await sleep(3000);
    }
    await shot(page, '03c-receipt-lost-recovered');
    const records = agentRecordsMatching('request', (record) => (record.text ?? '').startsWith(text));
    result.copies = records.length;
    if (records.length !== 1) throw new Error(`lost-receipt scenario delivered ${records.length} copies, expected exactly 1`);
    if ((await visibleLeafTextCount(page, '没发出去')) > 0) throw new Error('failure marker stuck after recovery');
    const bubbles = await page.getByText(text, { exact: true }).count();
    if (bubbles !== 1) throw new Error(`expected exactly 1 bubble, found ${bubbles}`);
    result.evidence = ['agent/request.jsonl', 'logs/proxy-events.jsonl', 'shots/03c-receipt-lost-failed.png', 'shots/03c-receipt-lost-recovered.png'];
  } finally {
    gates.swallowRpcResponses = false;
    gates.holdSessionDocReads = false;
    releaseHeldStreams();
  }
});


// 3d) Receipt lost AND the phone cannot see the synced status either: the
// failure marker is guaranteed to appear for a message the agent already
// received; triple-clicking resend must still land at exactly one copy.
await scenario('resend-after-receipt-lost', async (result) => {
  const text = `WFDEADD ${runId}`;
  result.sentText = text;
  await openSession(page, sessionIds.s3);
  gates.swallowRpcResponses = true;
  gates.holdSessionDocReads = true;
  // Sever the already-open session-room streams: the hold only catches new
  // reads, so without this the phone keeps receiving pushes on its existing
  // connection and the failure marker never becomes guaranteed.
  cutSessionRoomSockets();
  try {
    await sendMessage(page, text);
    await waitUntil(async () => Boolean(await findTurnId(page, text)), 15000, 'resend-lost bubble');
    const receipt = await waitAgentRecord('request', (record) => record.event === 'session/prompt' && (record.text ?? '').startsWith(text), 30000, 'resend-lost prompt receipt');
    result.agentReceivedAt = receipt.records[0].ts;
    result.receivedText = receipt.records[0].text;
    // No ACK (swallowed) and no status sync (doc reads held): the 15s RPC
    // timeout must surface an honest failure marker with the real reason.
    await waitForVisibleText(page, '没发出去', 25000, 'resend-lost failure visible');
    const statusText = (await readFailureStatusText(page)).trim();
    result.details.failureStatus = statusText;
    if (/执行机器拒绝|rejected/i.test(statusText)) {
      throw new Error(`resend-lost failure claimed a rejection that never happened: ${statusText}`);
    }
    await shot(page, '03d-resend-lost-failed');
    const recordsBeforeRetry = agentRecordsMatching('request', (record) => (record.text ?? '').startsWith(text)).length;
    if (recordsBeforeRetry !== 1) throw new Error(`agent had ${recordsBeforeRetry} copies before resending`);
    // Let the retry's request through. The phone's response read stays broken
    // while the doc freeze is on (its doc-pool sockets were cut on purpose
    // and the response-room live read is a known fragile path), so the
    // receiver-side evidence below is what counts, not the phone's ACK.
    gates.swallowRpcResponses = false;
    const dispatchRequestsBeforeResend = readProxyEvents().filter(
      (event) => event.event === 'dispatch_turn_request'
    ).length;
    const retry = page.getByRole('button', { name: /^(重发|Retry)$/ }).last();
    await retry.waitFor({ state: 'visible', timeout: 20000 });
    let clicks = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      try { await retry.click({ timeout: 4000 }); clicks++; } catch { break; }
      await sleep(120);
    }
    result.details.resendClicks = clicks;
    if (clicks < 1) throw new Error('no resend click landed on the failed bubble');
    await sleep(1500);
    // The resend really reached the executor: at least one new dispatch-turn
    // request passed the proxy after the failure marker was visible.
    const dispatchRequestsAfterResend = readProxyEvents().filter(
      (event) => event.event === 'dispatch_turn_request'
    ).length;
    result.details.resendDispatchRequests = dispatchRequestsAfterResend - dispatchRequestsBeforeResend;
    if (dispatchRequestsAfterResend <= dispatchRequestsBeforeResend) {
      throw new Error('resend clicks never produced a dispatch-turn request');
    }
    // Release the freeze: the buffered session doc data flows, the synced
    // status (the executor already ran this turn) hides the marker and
    // lights the delivered checkmark.
    gates.holdSessionDocReads = false;
    releaseHeldStreams();
    result.uiDeliveredAt = iso(await waitDeliveredByText(page, text, 45000));
    await sleep(2500);
    const records = agentRecordsMatching('request', (record) => (record.text ?? '').startsWith(text));
    result.copies = records.length;
    if (records.length !== 1) throw new Error(`after triple resend expected exactly 1 copy, found ${records.length}`);
    if ((await visibleLeafTextCount(page, '没发出去')) > 0) throw new Error('failure marker stuck after resend recovery');
    const bubbles = await page.getByText(text, { exact: true }).count();
    if (bubbles !== 1) throw new Error(`expected exactly 1 bubble, found ${bubbles}`);
    result.details.dispatchTurnRequestsTotal = readProxyEvents().filter((event) => event.event === 'dispatch_turn_request').length;
    result.evidence = ['agent/request.jsonl', 'logs/proxy-events.jsonl', 'shots/03d-resend-lost-failed.png'];
  } finally {
    gates.swallowRpcResponses = false;
    gates.holdSessionDocReads = false;
    releaseHeldStreams();
  }
});


// 4) Offline catch-up: five segments produced while the phone is away come
// back exactly once, in order, within ten seconds of reconnection.
await scenario('offline-catchup', async (result) => {
  await openSession(page, sessionIds.s4);
  const tag = `${runId}-catchup`;
  const text = `WFCATCHUP ${tag}`;
  result.sentText = text;
  await sendMessage(page, text);
  await waitAgentRecord('request', (record) => record.event === 'session/prompt' && (record.text ?? '').startsWith(text), 30000, 'catchup prompt receipt');
  // The turn is now running on the execution end: the phone must show the
  // running indicator before it goes offline, so "this round shows as ended"
  // below is a real transition, not a vacuous absence.
  await page.getByText(/^(思考中|探索中)$/).first().waitFor({ state: 'visible', timeout: 15000 });
  await setPhoneOffline(page, true);
  const expected = [1, 2, 3, 4, 5].map((index) => `WFCATCHUP ${tag} ${index}/5`);
  await waitUntil(async () => agentRecordsMatching('request', (record) => record.event === 'agent_message_chunk').length >= 5, 30000, 'five segments produced');
  await sleep(1500);
  // Streamed segments concatenate into ONE assistant message (ACP chunk
  // semantics), so count text occurrences in the transcript instead of
  // waiting for one element per segment.
  const countSegments = async (phonePage) =>
    phonePage.evaluate((segments) => {
      const text = [...document.querySelectorAll('[data-session-turn-id]')]
        .map((row) => row.textContent ?? '')
        .join('\u0000');
      return Object.fromEntries(
        segments.map((segment) => [segment, text.split(segment).length - 1])
      );
    }, expected);
  const offlineCounts = await countSegments(page);
  const offlineDomCount = Object.values(offlineCounts).reduce((sum, count) => sum + count, 0);
  result.details.segmentsSeenWhileOffline = offlineDomCount;
  await shot(page, '04-offline-during-catchup');
  if (offlineDomCount !== 0) throw new Error(`phone rendered ${offlineDomCount} segments while offline`);
  const onlineAt = Date.now();
  await setPhoneOffline(page, false);
  const catchupDeadline = onlineAt + 10000;
  await waitUntil(
    async () => Object.values(await countSegments(page)).every((count) => count === 1),
    Math.max(1000, catchupDeadline - Date.now()),
    'five catch-up segments visible after reconnect'
  );
  result.details.catchupMs = Date.now() - onlineAt;
  await shot(page, '04-catchup-recovered');
  // This round shows as ended: the running indicator is gone and stays gone.
  await page.getByText(/^(思考中|探索中)$/).first().waitFor({ state: 'hidden', timeout: 10000 });
  result.details.turnEndedIndicator = 'absent after recovery';
  for (let cycle = 1; cycle <= 3; cycle++) {
    await setPhoneOffline(page, true);
    await sleep(1200);
    await setPhoneOffline(page, false);
    await sleep(1800);
  }
  await sleep(1500);
  const recount = await countSegments(page);
  for (const [index, segment] of expected.entries()) {
    const count = recount[segment] ?? 0;
    if (count !== 1) throw new Error(`segment ${index + 1} rendered ${count} times after reconnect cycles, expected 1`);
  }
  const orderTexts = await page.evaluate(() =>
    [...document.querySelectorAll('[data-session-turn-id]')].map((row) => row.textContent ?? '')
  );
  // Streamed segments concatenate into one assistant message, so order is the
  // offset sequence inside that single row, not the row indexes.
  const containingText = orderTexts.find((rowText) => expected.every((segment) => rowText.includes(segment)));
  if (!containingText) throw new Error('no single rendered row contains all five catch-up segments');
  const positions = expected.map((segment) => containingText.indexOf(segment));
  result.details.segmentPositions = positions;
  if (positions.some((p) => p < 0) || positions.some((p, i) => i > 0 && p <= positions[i - 1])) {
    throw new Error(`segments out of order: ${JSON.stringify(positions)}`);
  }
  const readerPage = await newPhonePage();
  try {
    await openSession(readerPage, sessionIds.s4);
    // A freshly opened reader page renders its transcript asynchronously, so
    // wait until the five segments actually appear instead of sampling once.
    await waitUntil(
      async () => {
        const texts = await readerPage.evaluate(() =>
          [...document.querySelectorAll('[data-session-turn-id]')].map((row) => row.textContent ?? '')
        );
        return expected.every((segment) => texts.some((rowText) => rowText.includes(segment)));
      },
      30000,
      'independent reader sees the five segments'
    );
    const readerTexts = await readerPage.evaluate(() =>
      [...document.querySelectorAll('[data-session-turn-id]')].map((row) => row.textContent ?? '')
    );
    const readerJoined = readerTexts.join('\u0000');
    const readerCounts = Object.fromEntries(
      expected.map((segment) => [segment, readerJoined.split(segment).length - 1])
    );
    result.details.readerSegmentCounts = readerCounts;
    if (Object.values(readerCounts).some((count) => count !== 1)) {
      throw new Error(`independent reader segment counts wrong: ${JSON.stringify(readerCounts)}`);
    }
    const readerPositions = expected.map((segment) => readerJoined.indexOf(segment));
    result.details.readerSegmentPositions = readerPositions;
    if (readerPositions.some((p) => p < 0)) throw new Error(`independent reader missed segments: ${JSON.stringify(readerPositions)}`);
    if (readerPositions.some((p, i) => i > 0 && p <= readerPositions[i - 1])) {
      throw new Error(`independent reader segments out of order: ${JSON.stringify(readerPositions)}`);
    }
  } finally {
    await readerPage.context().close();
  }
  result.receivedText = expected.join(' | ');
  result.copies = agentRecordsMatching(
    'request',
    (record) => record.event === 'agent_message_chunk' && (record.text ?? '').includes(expected[0])
  ).length;
  if (result.copies !== 1) {
    throw Error(`agent produced segment 1 ${result.copies} times, expected 1`);
  }
  result.agentReceivedAt = agentRecordsMatching('request', (record) => record.event === 'agent_message_chunk')[0]?.ts ?? null;
  result.evidence = ['agent/request.jsonl', 'shots/04-offline-during-catchup.png', 'shots/04-catchup-recovered.png'];
});

// 5) Composer draft: typed text survives reload, alone and beside a failed
// bubble; sending clears it and never stuffs sent text back.
await scenario('composer-draft', async (result) => {
  await openSession(page, sessionIds.s5);
  const draftA = `WFDRAFT ${runId}a`;
  await composerOf(page).fill(draftA, { timeout: 15000 });
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
  await composerOf(page).waitFor({ state: 'visible', timeout: 30000 });
  await sleep(1200);
  const draftAfterReload = await composerOf(page).inputValue().catch(() => '');
  result.details.draftAfterReload = draftAfterReload;
  if (draftAfterReload !== draftA) throw new Error(`draft lost on reload: ${JSON.stringify(draftAfterReload)}`);
  await shot(page, '05-draft-reload');
  const failText = `WFDRAFTFAIL ${runId}`;
  const draftB = `WFDRAFT ${runId}b`;
  await setPhoneOffline(page, true);
  await sendMessage(page, failText);
  await waitForVisibleText(page, '没发出去', 25000, 'draft-scenario failure visible');
  await composerOf(page).fill(draftB, { timeout: 15000 });
  await setPhoneOffline(page, false);
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
  await composerOf(page).waitFor({ state: 'visible', timeout: 30000 });
  await sleep(1200);
  const draftAfterFailedReload = await composerOf(page).inputValue().catch(() => '');
  const failureStillVisible = (await visibleLeafTextCount(page, '没发出去')) > 0;
  result.details.draftAfterFailedReload = draftAfterFailedReload;
  result.details.failureBubbleAfterReload = failureStillVisible;
  await shot(page, '05-draft-and-failure-reload');
  if (draftAfterFailedReload !== draftB) throw new Error(`draft beside failed bubble lost on reload: ${JSON.stringify(draftAfterFailedReload)}`);
  if (!failureStillVisible) throw new Error('failed bubble disappeared on reload');
  await sleep(2000);
  const retry = page.getByRole('button', { name: /^(重发|Retry)$/ }).last();
  await retry.waitFor({ state: 'visible', timeout: 20000 });
  await retry.click({ timeout: 10000 });
  await waitUntil(async () => (await visibleLeafTextCount(page, '没发出去')) === 0, 45000, 'failure cleared after resend');
  await sleep(1500);
  const draftStillThere = await composerOf(page).inputValue().catch(() => '');
  if (draftStillThere !== draftB) throw new Error(`draft changed while the failed message was resent: ${JSON.stringify(draftStillThere)}`);
  await sendMessage(page, draftB);
  await waitAgentRecord('request', (record) => record.event === 'session/prompt' && (record.text ?? '').startsWith(draftB), 30000, 'draft send receipt');
  await sleep(1500);
  const composerAfterSend = await composerOf(page).inputValue().catch(() => '');
  result.details.composerAfterSend = composerAfterSend;
  if (composerAfterSend !== '') throw new Error(`composer not cleared after send: ${JSON.stringify(composerAfterSend)}`);
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
  await composerOf(page).waitFor({ state: 'visible', timeout: 30000 });
  await sleep(1200);
  const composerAfterReload = await composerOf(page).inputValue().catch(() => '');
  result.details.composerAfterReload = composerAfterReload;
  if (composerAfterReload !== '') throw new Error(`sent text stuffed back into composer after reload: ${JSON.stringify(composerAfterReload)}`);
  await shot(page, '05-draft-cleared-after-send');
  result.sentText = draftB;
  result.receivedText = draftB;
  result.evidence = ['shots/05-draft-reload.png', 'shots/05-draft-and-failure-reload.png', 'shots/05-draft-cleared-after-send.png'];
});

// 6) Measurement (recorded, not asserted): once the delivered checkmark is
// up, kill the execution end and bring it back. Does the message reach the
// agent at all afterwards, and how many copies are in the receipt log?
await scenario('ack-then-cli-restart', async (result) => {
  await openSession(page, sessionIds.s1);
  const text = `WFKILLA ${runId}`;
  result.sentText = text;
  await sendMessage(page, text);
  await waitUntil(async () => Boolean(await findTurnId(page, text)), 15000, 'kill bubble');
  const turnId = await findTurnId(page, text);
  result.uiDeliveredAt = iso(await waitDeliveredByText(page, text, 20000));
  await shot(page, '06-ack-before-kill');
  cliChild.kill('SIGTERM');
  await new Promise((resolve) => cliChild.once('close', resolve));
  cliChild = await startCli();
  await sleep(15000);
  const records = agentRecordsMatching('request', (record) => (record.text ?? '').startsWith(text));
  result.copies = records.length;
  result.agentReceivedAt = records[0]?.ts ?? null;
  result.receivedText = records[0]?.text ?? null;
  // The stale-ACP prompt replay used to duplicate this turn during shutdown
  // (the prompt was already written to the agent when the connection broke);
  // replay is now suppressed while the process is shutting down, so the
  // checkmark-then-restart measurement must land at exactly one copy.
  if (records.length !== 1) {
    throw new Error(`checkmark-then-restart delivered ${records.length} copies, expected exactly 1`);
  }
  result.details.measurement =
    'checkmark observed, then the execution end was killed and restarted; the receipt log must show exactly one copy';
  result.evidence = ['agent/request.jsonl', 'shots/06-ack-before-kill.png', 'logs/cli.log'];
});


// 7) Cold start after an execution-end restart: the ACK is immediate while
// the agent respawn + initialize + session restore take real time, so the
// honest intermediate state must be plainly visible before the checkmark.
await scenario('cold-start-intermediate-state', async (result) => {
  const text = `WFCOLD ${runId}`;
  result.sentText = text;
  await openSession(page, sessionIds.s1);
  const slowInitPath = path.join(dirs.control, 'slow-init');
  await fsp.writeFile(slowInitPath, 'on\n');
  try {
    cliChild.kill('SIGTERM');
    await new Promise((resolve) => cliChild.once('close', resolve));
    cliChild = await startCli();
    await sleep(2000);
    await armDeliveredTimer(page, text);
    await armIntermediateTimer(page);
    await sendMessage(page, text);
    // The ACK means "the executor stashed the turn": it must appear while the
    // slow agent is still coming up, with no failure marker in sight.
    await page.getByText('执行端已收下，正在交给 agent', { exact: false }).first().waitFor({ state: 'visible', timeout: 20000 });
    if ((await visibleLeafTextCount(page, '没发出去')) > 0) {
      throw new Error('cold start showed a failure marker instead of the intermediate state');
    }
    await shot(page, '07-cold-start-intermediate');
    const receipt = await waitAgentRecord('request', (record) => record.event === 'session/prompt' && (record.text ?? '').startsWith(text), 30000, 'cold-start prompt receipt');
    result.agentReceivedAt = receipt.records[0].ts;
    result.receivedText = receipt.records[0].text;
    // The processing status the checkmark follows is written after the prompt
    // reaches the agent, so the checkmark must appear a beat later. Wait for
    // it instead of reading a not-yet-fired observer (whose null would read
    // as the epoch).
    await waitUntil(async () => Boolean(await readDeliveredTime(page)), 30000, 'cold-start delivered check');
    result.uiDeliveredAt = iso(await readDeliveredTime(page));
    result.details.deliveredRowId = await page.evaluate(() => window.__wfDeliveredRowId ?? null);
    result.details.deliveredGroupHtmlHead = await page.evaluate(() =>
      (window.__wfDeliveredGroupHtml ?? '').slice(0, 1200)
    );
    result.details.deliveredEntryState = await page.evaluate(
      () => window.__wfDeliveredEntryState ?? null
    );
    const intermediateSeenAt = await readIntermediateTime(page);
    result.details.intermediateSeenAt = intermediateSeenAt ? iso(intermediateSeenAt) : null;
    if (!intermediateSeenAt) throw new Error('cold-start intermediate observer never fired');
    const agentReceiptMs = Date.parse(result.agentReceivedAt);
    if (agentReceiptMs > Date.parse(result.uiDeliveredAt)) {
      throw new Error(`checkmark (${result.uiDeliveredAt}) appeared before the agent receipt (${result.agentReceivedAt})`);
    }
    await sleep(2500);
    const records = agentRecordsMatching('request', (record) => (record.text ?? '').startsWith(text));
    result.copies = records.length;
    if (records.length !== 1) throw new Error(`cold start delivered ${records.length} copies, expected exactly 1`);
    await shot(page, '07-cold-start-delivered');
    result.evidence = ['agent/request.jsonl', 'logs/cli.log', 'shots/07-cold-start-intermediate.png', 'shots/07-cold-start-delivered.png'];
  } finally {
    await fsp.rm(slowInitPath, { force: true });
  }
});


// ── Report ───────────────────────────────────────────────────────────────────
const finishedAt = Date.now();
const pass = scenarioResults.length > 0 && scenarioResults.every((result) => result.pass);
const report = {
  pass,
  runId,
  startedAt: iso(runStartedAt),
  finishedAt: iso(finishedAt),
  durationMs: finishedAt - runStartedAt,
  webOrigin,
  machineName,
  scenarios: scenarioResults,
  limits: [
    'The local server and the production nginx both serve /ds/ over HTTP/1.1 (ops/lody-oss/nginx-public-web.inc uses proxy_http_version 1.1 with no http2 on the listener), so the browser per-origin connection budget applies to the real entry too; the product manages inside it and this check only splits test loopback ports so the harness does not starve the pool.',
    'The dispatch-turn ACK returns immediately (executor stashed the turn) and never occupies a control-channel slot; the delivered checkmark follows the entry status the machine syncs back after the prompt was written to the agent. Scenario 1 and the cold-start scenario assert the executor-accepted intermediate state renders between the ACK and the checkmark, and that the checkmark never precedes the agent receipt log entry (the receipt timestamp is written by the fake agent on stdin read).',
    'The stale-ACP prompt replay during process shutdown is suppressed (apps/cli/src/lib/cli-process-shutdown-state.ts); the checkmark-then-restart measurement asserts exactly one agent receipt. A stale connection that breaks outside shutdown can still be indistinguishable from a never-delivered prompt; that pre-existing release behavior is a documented limit, not a verified fix.',
  ],
};
await fsp.writeFile(path.join(proof, 'delivery.json'), JSON.stringify(report, null, 2) + '\n');
for (const result of scenarioResults) {
  console.log(`[delivery] ${result.name}: ${result.pass ? 'PASS' : 'FAIL'}`);
  if (!result.pass) console.log(`[delivery] ${result.name} error: ${result.error}`);
}
console.log(`[delivery] overall: ${pass ? 'PASS' : 'FAIL'}`);

// ── Cleanup: own PIDs only, headless browser, loopback-only pages ─────────────
try { await page.context().close(); } catch {}
try { await browser.close(); } catch {}
for (const { child, name } of children.splice(0).reverse()) {
  if (child.exitCode === null && !child.killed) {
    try { child.kill('SIGTERM'); } catch {}
  }
}
await sleep(1500);
await Promise.allSettled(webServers.map((server) => new Promise((resolve) => server.close(resolve))));
proxyLog.end();
cliLog.end();
loroLog.end();
await sleep(500);
console.log('Cleanup OK');
process.exit(pass ? 0 : 1);
