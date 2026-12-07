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
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { buildLegacyCli, buildReleaseWeb, LEGACY_CLI_REVISION } from './msg-delivery-legacy-cli.mjs';

const TOTAL_TIMEOUT_MS = 10 * 60 * 1000;
const runStartedAt = Date.now();
const runId = `w${Date.now().toString(36)}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const iso = (ms) => new Date(ms).toISOString();

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(scriptDir, '..', '..', '..');
const gitCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const fakeAgentPath = path.join(scriptDir, 'msg-delivery-fake-agent.mjs');
const leaseShimPath = path.join(scriptDir, 'msg-delivery-lease-port.mjs');
const faultShimPath = path.join(scriptDir, 'msg-delivery-cli-faults.mjs');
const cliEntry = path.join(root, 'apps', 'cli', 'dist-dev', 'index.js');
const loroBin = path.join(root, 'packages', 'loro-streams-rpc', 'node_modules', '.bin', 'loro');

const [distArg, proofArg] = process.argv.slice(2);
if (!distArg || !proofArg) {
  console.error('Usage: node apps/web-oss/scripts/msg-delivery-check.mjs DIST PROOF_DIR');
  process.exit(2);
}
const dist = path.resolve(distArg);
const proof = path.resolve(proofArg);
const reportPath = path.join(proof, 'delivery.json');
await fsp.mkdir(proof, { recursive: true });
await fsp.rm(reportPath, { force: true });

const failFast = async (message) => {
  console.error(`SETUP FAIL: ${message}`);
  throw new Error(message);
};

{
  const distReady = await fsp.stat(path.join(dist, 'index.html')).then((entry) => entry.isFile(), () => false);
  if (!distReady) await failFast(`missing built web dist at ${dist}`);
}
for (const required of [cliEntry, loroBin, fakeAgentPath, leaseShimPath, faultShimPath]) {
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
// A short alias into the evidence directory keeps macOS Unix socket paths
// within sun_path's limit while all CLI state remains under this run's proof.
const socketAliasRoot = fs.mkdtempSync('/tmp/lody-msg-delivery-');
process.on('exit', () => fs.rmSync(socketAliasRoot, { recursive: true, force: true }));
const makeCliTarget = async (label, entry, machineName) => {
  const runtime = path.join(dirs.runtime, label);
  const home = path.join(runtime, 'home');
  const tmp = path.join(runtime, 'tmp');
  const data = path.join(runtime, 'data');
  await Promise.all([home, tmp, data].map((dir) => fsp.mkdir(dir, { recursive: true })));
  const dataAlias = path.join(socketAliasRoot, label);
  await fsp.symlink(data, dataAlias);
  const proofRoot = await fsp.realpath(proof);
  for (const dir of await Promise.all([home, tmp, dataAlias].map((item) => fsp.realpath(item)))) {
    const relative = path.relative(proofRoot, dir);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error(`CLI ${label} state directory escaped the evidence directory: ${dir}`);
    }
  }
  if (Buffer.byteLength(path.join(dataAlias, 'run', 'lody-oss-loro-data-plane.sock')) > 103) {
    throw new Error(`LODY_DATA_DIR too long for its Unix sockets: ${dataAlias}`);
  }
  return { label, entry, machineName, home, tmp, data, dataAlias };
};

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
    const needed = [port, port + 1, port + 2, port + 3, port + 4, port + 5, port + 6, port + 7, port + 8];
    if (needed.includes(17789) || needed.at(-1) > 65535) continue;
    if ((await Promise.all(needed.map(portIsFree))).every(Boolean)) return port;
  }
  await failFast('could not reserve the fixture loopback ports');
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
  releaseWeb: basePort + 8,
};
const webOrigin = `http://127.0.0.1:${ports.web}`;
const releaseWebOrigin = `http://127.0.0.1:${ports.releaseWeb}`;
let releaseWebDist;
const cliOrigin = `http://127.0.0.1:${ports.cli}`;
console.log(`[ports] base=${basePort} web=${ports.web} cli=${ports.cli} streams=${ports.streams} lease=${ports.lease} splits=${ports.browserRpcRes},${ports.browserSession},${ports.browserOther}`);

// ── Web fixture: static dist + well-known + Streams proxy with test gates ────
const gates = { swallowRpcResponses: false, holdSessionDocReads: false, holdPhoneMetaWrites: false };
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
const browserPorts = new Set([ports.web, ports.browserRpcRes, ports.browserSession, ports.browserOther]);
const cutBrowserStreams = () => {
  let cut = 0;
  for (const port of browserPorts) {
    for (const socket of socketsByPort.get(port) ?? []) { socket.destroy(); cut++; }
  }
  return cut;
};
const trackSessionRoomSocket = (req, pathname) => {
  if (browserPorts.has(req.socket.localPort) && pathname.includes(':s:')) {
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
          if (incoming.readableEnded) res.end();
          else incoming.pipe(res);
        },
      };
      heldStreams.push(entry);
      incoming.on('error', () => { if (!res.headersSent) res.writeHead(502, corsHeaders); if (!res.writableEnded) res.end(); });
    }
  );
  upstream.on('error', () => { if (!res.headersSent) res.writeHead(502, corsHeaders); if (!res.writableEnded) res.end('upstream error'); });
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
};

const acknowledgeDroppedResponse = async (req, res, corsHeaders, event) => {
  try {
    // Keep the real stream at its current offset. The CLI receives a valid
    // append response while the browser's read stream has no ACK to consume.
    const head = await fetch(`http://127.0.0.1:${ports.streams}${req.url}`, {
      method: 'HEAD',
      signal: AbortSignal.timeout(5000),
    });
    if (head.status === 404) {
      // The daemon may append before the phone's PUT. Preserve the real 404
      // so the existing append/create path can establish the stream.
      res.writeHead(404, corsHeaders);
      return res.end();
    }
    const nextOffset = head.headers.get('stream-next-offset');
    if (!head.ok || !nextOffset) throw new Error(`response stream HEAD: ${head.status}, offset=${nextOffset}`);
    proxyEvent('rpc_response_swallowed', { ...event, nextOffset });
    res.writeHead(204, { ...corsHeaders, 'stream-next-offset': nextOffset });
    return res.end();
  } catch (error) {
    proxyEvent('rpc_swallow_fixture_error', { ...event, error: String(error) });
    if (!res.headersSent) res.writeHead(502, corsHeaders);
    return res.end(String(error));
  }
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
  // Hold every browser-side doc read that is not an RPC room, on every origin
  // port (the phone reconnects across the split ports; a single-port hold leaks
  // through a new connection). The execution end's own port is never held.
  if (
    gates.holdSessionDocReads &&
    (req.method === 'GET' || req.method === 'HEAD') &&
    browserPorts.has(localPort) &&
    !pathname.includes(':rpc:')
  ) {
    proxyEvent('session_doc_read_held', { path: pathname, port: localPort });
    return holdUpstream(req, res, corsHeaders);
  }
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const bodyText = body.toString('utf8');
    if (pathname.includes(':rpc:req:') && body.length) {
      if (bodyText.includes('session/dispatch-turn')) proxyEvent('dispatch_turn_request', { path: pathname, port: localPort, snippet: bodyText });
      if (bodyText.includes('"session/steer"')) proxyEvent('steer_request', { path: pathname, port: localPort });
      if (bodyText.includes('"session/cancel"')) proxyEvent('cancel_request', { path: pathname, port: localPort, snippet: bodyText });
    }
    if (localPort === ports.cli && pathname.includes(':rpc:res:') && req.method === 'POST') {
      if (gates.swallowRpcResponses && bodyText.includes('"session/dispatch-turn"')) {
        void acknowledgeDroppedResponse(req, res, corsHeaders, { path: pathname, port: localPort, snippet: bodyText });
        return;
      }
      proxyEvent('rpc_response_append', { path: pathname, port: localPort, bytes: body.length, snippet: bodyText });
    }
    const forward = () => {
      if (res.destroyed) return;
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
    };
    if (gates.holdPhoneMetaWrites && browserPorts.has(localPort) &&
      req.method === 'POST' && pathname === '/ds/lody/lw_local:meta') {
      proxyEvent('phone_meta_write_held', { path: pathname, port: localPort });
      heldStreams.push({ release: forward });
      return;
    }
    forward();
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
  const assets = req.socket.localPort === ports.releaseWeb ? releaseWebDist : dist;
  if (!assets) {
    res.writeHead(503);
    return res.end();
  }
  let file = path.resolve(assets, '.' + pathname);
  if (file !== assets && !file.startsWith(assets + path.sep)) {
    res.writeHead(403);
    return res.end('forbidden');
  }
  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile()) throw new Error('not a file');
  } catch {
    file = path.join(assets, 'index.html');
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
const children = [];
const scenarioResults = [];
let activeScenario;
let browser;
let consoleLog;
const hardStop = setTimeout(() => {
  const error = 'Message delivery check exceeded its ten-minute deadline';
  console.error(error);
  fs.writeFileSync(reportPath, JSON.stringify({
    runId, pass: false, error, scenarios: activeScenario
      ? [...scenarioResults, { ...activeScenario, pass: false, error }]
      : scenarioResults,
  }, null, 2) + '\n');
  for (const { child } of children) if (isRunning(child)) child.kill('SIGKILL');
  void browser?.close().finally(() => process.exit(1));
  setTimeout(() => process.exit(1), 1000).unref();
}, Math.max(1, TOTAL_TIMEOUT_MS - (Date.now() - runStartedAt)));
const isRunning = (child) => child && child.exitCode === null && child.signalCode === null;
const stopCli = async (child, action = 'SIGTERM', marker = runId) => {
  if (!isRunning(child)) throw new Error(`CLI is already stopped: pid=${child?.pid}`);
  const exit = new Promise((resolve) => child.once('close', (code, signal) =>
    resolve({ code, signal, exitedAt: iso(Date.now()) })));
  const requestedAt = iso(Date.now());
  if (action === 'uncaught') {
    await fsp.writeFile(path.join(dirs.control, `uncaught-${child.pid}`), marker);
  } else if (!child.kill(action)) {
    throw new Error(`Could not signal own CLI pid=${child.pid} with ${action}`);
  }
  let timer;
  try {
    const outcome = await Promise.race([exit, new Promise((_, reject) => {
      timer = setTimeout(() => {
        if (isRunning(child)) child.kill('SIGKILL');
        reject(new Error(`CLI pid=${child.pid} did not exit after ${action}`));
      }, 15000);
    })]);
    return { pid: child.pid, action, requestedAt, ...outcome };
  } finally {
    clearTimeout(timer);
  }
};

let exitCode = 1;
try {
for (const port of [ports.web, ports.browserRpcRes, ports.browserSession, ports.browserOther, ports.cli, ports.releaseWeb]) {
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
const currentCli = await makeCliTarget('current', cliEntry, machineName);
const cliEnv = (target) => ({
  PATH: process.env.PATH,
  HOME: target.home,
  TMPDIR: target.tmp,
  LODY_DATA_DIR: target.dataAlias,
  LODY_PLATFORM: 'self-hosted',
  LODY_OSS_CONTROL_URL: cliOrigin,
  LODY_OSS_UPDATE_URL: cliOrigin,
  LODY_RUNTIME_BASE_URL: `${webOrigin}/test-runtime-artifacts`,
  LODY_MSG_DELIVERY_LEASE_PORT: String(ports.lease),
  NO_PROXY: '127.0.0.1,localhost',
  no_proxy: '127.0.0.1,localhost',
});

const cliFaultLog = logFile('cli-faults.jsonl');
const startCli = async (target = currentCli, extraEnv = {}) => {
  const faults = target === currentCli
    ? ['--import', faultShimPath]
    : [];
  const child = spawnTracked(target.label, process.execPath, [
    '--import', leaseShimPath, ...faults, target.entry, 'start', '--machine-name', target.machineName,
  ], {
    env: {
      ...cliEnv(target),
      ...extraEnv,
      LODY_MSG_DELIVERY_FAULTS: JSON.stringify([fakeAgentPath, dirs.control, cliFaultLog]),
    },
    cwd: target.home, stdio: ['ignore', 'pipe', 'pipe'],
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
    if (!isRunning(child)) await failFast(`CLI exited early: code=${child.exitCode} signal=${child.signalCode}`);
    await sleep(250);
  }
  console.log(`[cli] ready pid=${child.pid} notes=${JSON.stringify(cliStartupNotes)}`);
  return child;
};
let cliChild = await startCli();

const runCli = (args, { timeoutMs = 60000, target = currentCli } = {}) =>
  new Promise((resolve, reject) => {
    const child = spawnTracked(`${target.label}-command`, process.execPath, ['--import', leaseShimPath, target.entry, ...args], {
      env: cliEnv(target), cwd: target.home, stdio: ['ignore', 'pipe', 'pipe'],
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
const registerAgent = async (agentName, channel, target = currentCli) => {
  const output = await runCli([
    'agent-config', 'create', '--machine', target.machineName,
    '--agent-type', `wf-msg-${channel}`,
    '--name', agentName,
    '--command', process.execPath,
    '--arg', fakeAgentPath,
    '--arg', channel,
    '--arg', path.join(dirs.agent, `${channel}.jsonl`),
    '--arg', dirs.control,
    '--json',
  ], { target });
  const parsed = parseJsonLine(output.stdout);
  if (!parsed?.ok) await failFast(`agent-config create failed for ${agentName}: ${output.stdout}\n${output.stderr}`);
  console.log(`[agent] registered ${agentName} (${channel} channel)`);
};
await registerAgent(agentNameRequest, 'request');
await registerAgent(agentNamePrompt, 'prompt');

const seedSession = async (agentName, label, target = currentCli) => {
  const output = await runCli([
    'session', 'create', '--machine', target.machineName,
    '--agent-config', agentName,
    '--title', `wf msg ${label} ${runId}`,
    '--prompt', `WF seed ${label} ${runId}`,
    '--wait', '--timeout', '90', '--json',
  ], { timeoutMs: 120000, target });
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
consoleLog = fs.createWriteStream(logFile('browser-console.log'), { flags: 'a' });
browser = await chromium.launch({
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
const attachRouting = (page, origin) =>
  page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if ((origin === webOrigin && browserOffline) || url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/ds/')) return route.continue();
    const decoded = decodeURIComponent(url.pathname);
    if (request.method() === 'GET' || request.method() === 'HEAD') {
      const streamId = streamIdOf(decoded);
      const port = streamId.includes(':rpc:res:')
        ? ports.browserRpcRes
        : streamId.startsWith('lw_local:s:')
          ? ports.browserSession
          : streamId === 'lw_local:meta'
            ? Number(new URL(origin).port)
            : ports.browserOther;
      if (String(port) === url.port) return route.continue();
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

const newPhonePage = async (origin = webOrigin) => {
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
  await attachRouting(page, origin);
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

const openSession = async (page, sessionId, { timeoutMs = 45000, origin = webOrigin } = {}) => {
  await page.goto(`${origin}/local/sessions/${sessionId}`, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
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
                promptDelivery: message.promptDelivery ?? null,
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
const armIntermediateTimer = (page, marker) =>
  page.evaluate((needle) => {
    const title = '执行端已收下，正在交给 agent。';
    window.__wfIntermediateAt = null;
    window.__wfSendFailureAt = null;
    const observer = new MutationObserver(() => {
      const rows = [...document.querySelectorAll('[data-session-turn-id][data-session-turn-role="user"]')];
      const group = rows.find((row) => row.textContent.trim() === needle)
        ?.closest('div[class*="group/usermsg"]');
      if (group?.querySelector(`[title="${title}"]`)) {
        window.__wfIntermediateAt ??= Date.now();
      }
      if ([...(group?.querySelectorAll('[role="status"]') ?? [])].some((item) =>
        item.textContent.includes('没发出去') && item.getClientRects().length > 0)) {
        window.__wfSendFailureAt ??= Date.now();
      }
      if (window.__wfIntermediateAt && window.__wfSendFailureAt) {
        observer.disconnect();
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['title'] });
  }, marker);
const readIntermediateTime = (page) => page.evaluate(() => window.__wfIntermediateAt ?? null);

const turnGroup = (page, turnId) => page.locator('div[class*="group/usermsg"]').filter({
  has: page.locator(`[data-session-turn-id="${turnId}"][data-session-turn-role="user"]`),
});
const failureStatus = (group) => group.getByRole('status').filter({ hasText: '没发出去' });
const retryButton = (group) => group.getByRole('button', { name: /^(重发|Retry)$/ });
const deliveredCheck = (group) => group.locator('[title="已送达"]');
const acceptedStatus = (group) => group.locator('[title="执行端已收下，正在交给 agent。"]');
const sendingMark = (group) => group.locator('[title="正在发送"]');
const waitForPageQueueAck = async (group, legacy) => {
  if (legacy) {
    await waitUntil(
      async () => !(await failureStatus(group).isVisible()),
      8000,
      'page cleared the offline failure after the queue ACK'
    );
    return;
  }
  await acceptedStatus(group).waitFor({ state: 'visible', timeout: 8000 });
};
const tapResendThreeTimes = async (page, retry, result) => {
  await retry.tap({ trial: true, timeout: 10000 });
  const box = await retry.boundingBox();
  if (!box) throw new Error('resend button disappeared before the first tap');
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await retry.tap({ timeout: 10000 });
  const timestamps = [iso(Date.now())];
  result.details.resendTaps = { ...point, timestamps };
  // The first tap must hit the control. Subsequent taps keep striking the
  // same spot even if React disables or removes it.
  for (let attempt = 1; attempt < 3; attempt++) {
    await page.touchscreen.tap(point.x, point.y);
    timestamps.push(iso(Date.now()));
  }
  result.details.resendClicks = timestamps.length;
};
const requireTurnId = async (page, text) => {
  let turnId;
  await waitUntil(async () => {
    turnId = await findTurnId(page, text);
    return turnId?.includes('-');
  }, 15000, `durable user bubble for ${text}`);
  return turnId;
};
const requireFailureReason = async (page, turnId, reason) => {
  const status = failureStatus(turnGroup(page, turnId));
  await status.waitFor({ state: 'visible', timeout: 25000 });
  const text = (await status.innerText()).trim();
  if (!reason.test(text)) throw new Error(`wrong failure reason for ${turnId}: ${text}`);
  return text;
};

const rpcEvent = (eventName, turnId, since = 0) =>
  readProxyEvents().find((event) =>
    event.event === eventName && Date.parse(event.ts) >= since && event.snippet?.includes(turnId));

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
  activeScenario = result;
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
    gates.holdPhoneMetaWrites = false;
    releaseHeldStreams();
    if (browserOffline) await setPhoneOffline(page, false).catch(() => {});
    if (!isRunning(cliChild) && name !== 'legacy-cli-compatibility') {
      try { cliChild = await startCli(); } catch (error) {
        console.log(`[scenario:${name}] CLI restart after failure failed: ${error}`);
      }
    }
  }
  result.durationMs = Date.now() - startedAt;
  scenarioResults.push(result);
  activeScenario = undefined;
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
  await armIntermediateTimer(page, text);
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
  await stopCli(cliChild);
  console.log(`[cli] stopped pid=${cliPid}`);
  await sleep(1500);
  await sendMessage(page, text);
  const turnId = await requireTurnId(page, text);
  const statusText = await requireFailureReason(page, turnId, /^没发出去\s*[·：:]?\s*连接不可用[。.]?$/);
  await shot(page, '03a-cli-down-failed');
  result.details.turnId = turnId;
  const recordsBefore = agentRecordsMatching('request', (record) => (record.text ?? '').startsWith(text));
  if (recordsBefore.length !== 0) throw new Error(`agent already has ${recordsBefore.length} copies while the execution end was down`);
  result.details.failureStatus = statusText.trim();
  cliChild = await startCli();
  await sleep(2000);
  const retry = retryButton(turnGroup(page, turnId));
  await retry.waitFor({ state: 'visible', timeout: 20000 });
  await tapResendThreeTimes(page, retry, result);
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
  // Start with an idle session so the previous scenario's active dispatch
  // watcher cannot pick up the offline bubble as it reconnects.
  await openSession(page, sessionIds.s5);
  await setPhoneOffline(page, true);
  await sendMessage(page, text);
  const turnId = await requireTurnId(page, text);
  const statusText = await requireFailureReason(page, turnId, /^没发出去\s*[·：:]?\s*连接不可用[。.]?$/);
  await shot(page, '03b-offline-failed');
  const recordsBefore = agentRecordsMatching('request', (record) => (record.text ?? '').startsWith(text));
  if (recordsBefore.length !== 0) throw new Error(`agent received ${recordsBefore.length} copies while the phone was offline`);
  result.details.failureStatus = statusText.trim();
  result.details.turnId = turnId;
  await setPhoneOffline(page, false);
  await sleep(2500);
  const retry = retryButton(turnGroup(page, turnId));
  await retry.waitFor({ state: 'visible', timeout: 10000 });
  await tapResendThreeTimes(page, retry, result);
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
    const turnId = await requireTurnId(page, text);
    result.details.turnId = turnId;
    const receipt = await waitAgentRecord('request', (record) => record.event === 'session/prompt' && (record.text ?? '').startsWith(text), 30000, 'receipt-lost prompt receipt');
    result.agentReceivedAt = receipt.records[0].ts;
    result.receivedText = receipt.records[0].text;
    await waitUntil(() => rpcEvent('rpc_response_swallowed', turnId), 5000, 'fixture swallowed the dispatch ACK');
    let sawFailure = false;
    try {
      await failureStatus(turnGroup(page, turnId)).waitFor({ state: 'visible', timeout: 22000 });
      sawFailure = true;
    } catch {
      result.details.failureStatus = 'not shown before delivery';
    }
    if (sawFailure) {
      result.details.failureStatus = await requireFailureReason(page, turnId, /^没发出去\s*[·：:]?\s*等待送达确认超时[。.]?$/);
      await shot(page, '03c-receipt-lost-failed');
    }
    result.details.sawFailure = sawFailure;
    result.details.storedFailuresAtCheck = await page
      .evaluate(() => localStorage.getItem('lody-session-send-failures'))
      .catch(() => null);
    gates.swallowRpcResponses = false;
    if (sawFailure) {
      await retryButton(turnGroup(page, turnId)).click({ timeout: 10000 });
      result.details.retriedWhileUnconfirmed = true;
    }
    gates.holdSessionDocReads = false;
    releaseHeldStreams();
    result.uiDeliveredAt = iso(await waitDeliveredByText(page, text, 30000));
    if (sawFailure) await sleep(3000);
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
    await armIntermediateTimer(page, text);
    await sendMessage(page, text);
    const turnId = await requireTurnId(page, text);
    const group = turnGroup(page, turnId);
    const receipt = await waitAgentRecord('request', (record) => record.event === 'session/prompt' && (record.text ?? '').startsWith(text), 30000, 'resend-lost prompt receipt');
    result.agentReceivedAt = receipt.records[0].ts;
    result.receivedText = receipt.records[0].text;
    // No ACK (swallowed) and no status sync (doc reads held): the 15s RPC
    // timeout must surface an honest failure marker with the real reason.
    result.details.failureStatus = await requireFailureReason(page, turnId, /^没发出去\s*[·：:]?\s*等待送达确认超时[。.]?$/);
    const swallowed = rpcEvent('rpc_response_swallowed', turnId);
    if (!swallowed || swallowed.port !== ports.cli) throw new Error('initial dispatch response was not swallowed on the fixture CLI port');
    await shot(page, '03d-resend-lost-failed');
    const recordsBeforeRetry = agentRecordsMatching('request', (record) => (record.text ?? '').startsWith(text)).length;
    if (recordsBeforeRetry !== 1) throw new Error(`agent had ${recordsBeforeRetry} copies before resending`);
    // Restore the RPC response path first, keeping the document gate closed
    // so the rendered intermediary has to come from the retry's real ACK.
    gates.swallowRpcResponses = false;
    const dispatchCount = () => readProxyEvents().filter((event) =>
      event.event === 'dispatch_turn_request' && event.snippet?.includes(turnId)
    ).length;
    const dispatchRequestsBeforeResend = dispatchCount();
    const retryStartedAt = Date.now();
    const retry = retryButton(group);
    await retry.waitFor({ state: 'visible', timeout: 20000 });
    await tapResendThreeTimes(page, retry, result);
    await sleep(1500);
    // The resend really reached the executor: at least one new dispatch-turn
    // request passed the proxy after the failure marker was visible.
    const dispatchRequestsAfterResend = dispatchCount();
    result.details.resendDispatchRequests = dispatchRequestsAfterResend - dispatchRequestsBeforeResend;
    if (dispatchRequestsAfterResend <= dispatchRequestsBeforeResend) {
      throw new Error('resend clicks never produced a dispatch-turn request');
    }
    await acceptedStatus(group).waitFor({ state: 'visible', timeout: 15000 });
    const retryAck = rpcEvent('rpc_response_append', turnId, retryStartedAt);
    if (parseJsonLine(retryAck?.snippet ?? '', '"result"')?.result?.accepted !== true) {
      throw new Error('the retry did not produce a real accepted dispatch ACK');
    }
    result.cliAcceptedAt = retryAck.ts;
    const intermediateAt = await readIntermediateTime(page);
    if (!intermediateAt || intermediateAt < Date.parse(swallowed.ts) ||
      await failureStatus(group).isVisible() || await deliveredCheck(group).isVisible()) {
      throw new Error('retry ACK did not replace the failed bubble with the accepted, still-unconfirmed state');
    }
    result.details.intermediateSeenAt = iso(intermediateAt);
    await shot(page, '03d-resend-lost-intermediate');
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
    result.details.dispatchTurnRequestsTotal = dispatchCount();
    await shot(page, '03d-resend-lost-recovered');
    result.evidence = ['agent/request.jsonl', 'logs/proxy-events.jsonl', 'shots/03d-resend-lost-failed.png',
      'shots/03d-resend-lost-intermediate.png', 'shots/03d-resend-lost-recovered.png'];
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

const promptReceipts = (text) => agentRecordsMatching('request', (record) =>
  record.event === 'session/prompt' && record.text?.includes(text)
);
const promptResponse = (receipt) => agentRecordsMatching('request', (record) =>
  record.event === 'session/prompt_response' && record.pid === receipt.pid && record.id === receipt.id
)[0];
const verifySingleReceipt = (result, text) => {
  const records = promptReceipts(text);
  result.copies = records.length;
  result.agentReceivedAt = records[0]?.ts ?? null;
  result.receivedText = records[0]?.text ?? null;
  if (records.length !== 1 || records[0].text !== text) {
    throw new Error(`expected one exact agent receipt for ${text}: ${JSON.stringify(records)}`);
  }
  return records[0];
};
const waitForPrompt = (text) =>
  waitAgentRecord('request', (entry) =>
    entry.event === 'session/prompt' && entry.text?.includes(text), 25000, text
  );
const captureRequestStream = async (name, turnId) => {
  const request = rpcEvent('dispatch_turn_request', turnId);
  if (!request || !browserPorts.has(request.port)) {
    throw new Error(`no phone dispatch-turn RPC observed for ${turnId}`);
  }
  const response = await fetch(`http://127.0.0.1:${ports.streams}${request.path}?offset=-1`, {
    signal: AbortSignal.timeout(5000),
  });
  const raw = await response.text();
  if (!response.ok || !raw.includes(turnId) || !raw.includes('"session/dispatch-turn"')) {
    throw new Error(`independent request stream lacks dispatch for ${turnId}: HTTP ${response.status}`);
  }
  const file = `logs/${name}-request-stream.json`;
  await fsp.writeFile(path.join(proof, file), JSON.stringify({
    readAt: iso(Date.now()), status: response.status, stream: request.path, request, body: raw,
  }, null, 2) + '\n');
  return file;
};
const readBackUserTurn = async (sessionId, turnId, text) => {
  const readerPage = await newPhonePage();
  try {
    await openSession(readerPage, sessionId);
    const readerTurnId = await requireTurnId(readerPage, text);
    const rows = await readerPage.locator('[data-session-turn-id][data-session-turn-role="user"]').evaluateAll(
      (entries, needle) => entries.filter((entry) => entry.textContent.trim() === needle)
        .map((entry) => ({ id: entry.dataset.sessionTurnId, text: entry.textContent.trim() })),
      text
    );
    if (readerTurnId !== turnId || rows.length !== 1) {
      throw new Error(`reader did not see exactly the original turn ${turnId}: ${JSON.stringify(rows)}`);
    }
    return { readAt: iso(Date.now()), ...rows[0], copies: rows.length };
  } finally {
    await readerPage.context().close();
  }
};
const waitForFault = async (event, marker, source = 'daemon') => {
  if (source === 'daemon') {
    let fault;
    await waitUntil(async () => {
      const log = await fsp.readFile(cliFaultLog, 'utf8').catch(() => '');
      fault = log.split('\n').filter(Boolean).map((line) => JSON.parse(line))
        .find((entry) => entry.event === event && entry.marker === marker);
      return fault;
    }, 25000, event);
    return fault;
  }
  const { records } = await waitAgentRecord('request', (record) =>
    record.event === event && record.marker === marker, 25000, event
  );
  return records[0];
};
const releaseControl = (marker) => fsp.writeFile(path.join(dirs.control, `release-${marker}`), 'go\n');
const restartCurrentCli = async () => {
  await stopCli(cliChild);
  cliChild = await startCli();
};

const handoffFailures = [
  { name: 'agent-start', sessionId: sessionIds.s1, init: 'fail', event: 'initialize_failed' },
  { name: 'prompt-write', sessionId: sessionIds.s2Request, event: 'prompt_write_failed' },
  { name: 'cancel', sessionId: sessionIds.s3, init: 'hold', event: 'initialize_blocked' },
];

for (const [index, fault] of handoffFailures.entries()) {
  const name = `handoff-failure-${fault.name}`;
  await scenario(name, async (result) => {
    const marker = `${runId}-${fault.name}`;
    const text = `WFHANDOFF ${marker}`;
    const shotName = `08${index + 1}-${fault.name}`;
    result.sentText = text;
    const faultPath = path.join(dirs.control, fault.init ? 'initialize-fault' : 'fail-prompt-write');
    if (fault.init) await restartCurrentCli();
    await openSession(page, fault.sessionId);
    await fsp.writeFile(faultPath, fault.init ? JSON.stringify({ kind: fault.init, marker }) : marker);
    try {
      await sendMessage(page, text);
      const turnId = await requireTurnId(page, text);
      const group = turnGroup(page, turnId);
      result.details.turnId = turnId;
      result.details.fault = await waitForFault(fault.event, marker, fault.init ? 'agent' : 'daemon');
      if (fault.name === 'cancel') {
        await page.getByRole('button', { name: /^(停止|Stop)$/ }).click({ timeout: 20000 });
        await waitUntil(
          () => readProxyEvents().some((event) =>
            event.event === 'cancel_request' && event.snippet?.includes(fault.sessionId) &&
            Date.parse(event.ts) >= Date.parse(result.details.fault.ts)),
          6000, 'real cancel request after blocked initialization'
        );
      }
      result.details.failureStatus = await requireFailureReason(
        page, turnId, /^没发出去\s*[·：:]?\s*执行端没能把这条消息交给 agent[。.]?$/
      );
      result.details.receiptsBeforeRetry = promptReceipts(text).length;
      if (result.details.receiptsBeforeRetry !== 0 || await deliveredCheck(group).isVisible()) {
        throw new Error('pre-handoff fault already delivered or lit the checkmark');
      }
      await shot(page, `${shotName}-failed`);
      await fsp.rm(faultPath, { force: true });
      if (fault.init === 'hold') await releaseControl(marker);
      await retryButton(group).click({ timeout: 10000 });
      await waitForPrompt(text);
      result.uiDeliveredAt = iso(await waitDeliveredByText(page, text, 25000));
      await waitUntil(() => promptReceipts(text).some(promptResponse), 15000, 'retried prompt finished');
      result.details.serverTurn = await readBackUserTurn(fault.sessionId, turnId, text);
      result.details.requestStreamFile = await captureRequestStream(name, turnId);
      verifySingleReceipt(result, text);
      if (await failureStatus(group).isVisible() || await retryButton(group).isVisible()) {
        throw new Error('retry left an actionable failure on the delivered bubble');
      }
      await shot(page, `${shotName}-recovered`);
      result.evidence = ['agent/request.jsonl', 'logs/cli.log',
        result.details.requestStreamFile, `shots/${shotName}-failed.png`, `shots/${shotName}-recovered.png`];
      if (!fault.init) result.evidence.push('logs/cli-faults.jsonl');
    } finally {
      await fsp.rm(faultPath, { force: true });
      if (fault.init === 'hold') await releaseControl(marker);
    }
  });
}

await scenario('post-receipt-agent-failure', async (result) => {
  const marker = `${runId}-post-receipt`;
  const text = `WFPOSTFAIL ${marker}`;
  const sessionId = sessionIds.s5;
  result.sentText = text;
  await openSession(page, sessionId);
  try {
    await sendMessage(page, text);
    const turnId = await requireTurnId(page, text);
    const group = turnGroup(page, turnId);
    const { records: [receipt] } = await waitForPrompt(text);
    result.uiDeliveredAt = iso(await waitDeliveredByText(page, text, 20000));
    if (promptResponse(receipt)) throw new Error('fixture returned before handoff was confirmed');
    await shot(page, '084-post-receipt-before-failure');
    await releaseControl(marker);
    await waitUntil(() => promptResponse(receipt)?.error, 10000, 'agent returns its injected failure');
    result.details.agentError = promptResponse(receipt);
    await sendButtonOf(page).waitFor({ state: 'visible', timeout: 20000 });
    result.details.serverTurn = await readBackUserTurn(sessionId, turnId, text);
    result.details.requestStreamFile = await captureRequestStream('post-receipt-failure', turnId);
    if (!await deliveredCheck(group).isVisible() || await failureStatus(group).isVisible() ||
        await retryButton(group).isVisible()) {
      throw new Error('failure after receipt removed the checkmark or offered to resend');
    }
    verifySingleReceipt(result, text);
    await shot(page, '084-post-receipt-failed');
    result.evidence = ['agent/request.jsonl', 'logs/cli.log', result.details.requestStreamFile,
      'shots/084-post-receipt-before-failure.png', 'shots/084-post-receipt-failed.png'];
  } finally {
    await releaseControl(marker);
  }
});

// Kill only the owned daemon while an already received prompt is blocked.
// A fresh send after restart exercises the same session and agent connection
// before we count the original receipt again.
for (const [index, action] of ['SIGTERM', 'SIGKILL', 'uncaught'].entries()) {
  const name = action === 'SIGTERM' ? 'ack-then-cli-restart' : `ack-then-cli-${action.toLowerCase()}-restart`;
  await scenario(name, async (result) => {
    const marker = `${runId}-${action}`;
    const text = `WFHOLD ${marker}`;
    const sessionId = [sessionIds.s1, sessionIds.s2Request, sessionIds.s3][index];
    result.sentText = text;
    await openSession(page, sessionId);
    try {
      await sendMessage(page, text);
      const turnId = await requireTurnId(page, text);
      const { records: [receipt] } = await waitForPrompt(text);
      result.details.receiptBeforeCrash = receipt;
      result.uiDeliveredAt = iso(await waitDeliveredByText(page, text, 20000));
      await shot(page, `06${index + 1}-blocked-before-crash`);
      if (promptResponse(receipt)) throw new Error('agent already returned the prompt before the crash');
      const oldCli = cliChild;
      const stopped = await stopCli(oldCli, action, marker);
      result.details.stop = stopped;
      if (action === 'SIGKILL' && stopped.signal !== 'SIGKILL') {
        throw new Error(`expected SIGKILL exit, got ${JSON.stringify(stopped)}`);
      }
      if (action === 'uncaught') {
        const fault = await waitForFault('uncaught_exception_injected', marker);
        result.details.exception = fault;
        const monitor = await waitForFault('uncaught_exception_observed', marker);
        if (monitor.pid !== oldCli.pid || monitor.threadId !== 0 || monitor.origin !== 'uncaughtException') {
          throw new Error('Node did not observe an uncaught exception in the targeted daemon');
        }
        result.details.exceptionMonitor = monitor;
        const log = await fsp.readFile(logFile('cli.log'), 'utf8');
        if (fault.pid !== oldCli.pid || fault.threadId !== 0 || fault.exceptionHandlers < 1 || stopped.code !== 1 ||
            !log.includes(`Uncaught exception in CLI: Error: Fixture uncaught exception: ${marker}`)) {
          throw new Error('fixture did not take the real CLI uncaught exception shutdown path');
        }
      }
      if (Date.parse(receipt.ts) > Date.parse(stopped.requestedAt) || promptResponse(receipt)) {
        throw new Error('could not prove the prompt was outstanding throughout CLI exit');
      }
      cliChild = await startCli();
      result.details.restartPid = cliChild.pid;
      // Let a regression in replay complete, so that it is counted as a
      // duplicate even if it would otherwise block the recovery probe.
      await releaseControl(marker);
      await openSession(page, sessionId);
      const probe = `WF recovery probe ${marker}`;
      await sendMessage(page, probe);
      await waitForPrompt(probe);
      await waitDeliveredByText(page, probe, 25000);
      result.details.serverTurn = await readBackUserTurn(sessionId, turnId, text);
      result.details.requestStreamFile = await captureRequestStream(`restart-${action}`, turnId);
      result.details.agentPipeClosed = agentRecordsMatching('request', (entry) =>
        entry.event === 'session/prompt_disconnected' && entry.pid === receipt.pid &&
        entry.id === receipt.id)[0] ?? null;
      verifySingleReceipt(result, text);
      result.details.receiptExplanation =
        'The original agent logged the prompt before shutdown and the harness withheld its reply until after the old daemon exited. The restarted daemon processed another message in the session and the original still had one receipt.';
      await shot(page, `06${index + 1}-after-restart`);
      result.evidence = ['agent/request.jsonl', 'logs/cli.log', result.details.requestStreamFile,
        `shots/06${index + 1}-blocked-before-crash.png`, `shots/06${index + 1}-after-restart.png`];
      if (action === 'uncaught') result.evidence.push('logs/cli-faults.jsonl');
    } finally {
      await releaseControl(marker);
      result.copies = promptReceipts(text).length;
    }
  });
}

await scenario('unhanded-turn-recovered-after-restart', async (result) => {
  const marker = `${runId}-unhanded`;
  const text = `WFUNHANDED ${marker}`;
  const sessionId = sessionIds.s4;
  const initPath = path.join(dirs.control, 'initialize-fault');
  result.sentText = text;
  await restartCurrentCli();
  await openSession(page, sessionId);
  await fsp.writeFile(initPath, JSON.stringify({ kind: 'hold', marker }));
  try {
    await sendMessage(page, text);
    const turnId = await requireTurnId(page, text);
    result.details.blockedAt = (await waitForFault('initialize_blocked', marker, 'agent')).ts;
    result.details.persistedBeforeCrash = await readBackUserTurn(sessionId, turnId, text);
    result.details.receiptsBeforeCrash = promptReceipts(text).length;
    if (result.details.receiptsBeforeCrash !== 0) throw new Error('prompt reached agent before startup release');
    await shot(page, '064-unhanded-before-crash');
    result.details.stop = await stopCli(cliChild, 'SIGKILL');
    await fsp.rm(initPath);
    cliChild = await startCli();
    await waitForPrompt(text);
    result.uiDeliveredAt = iso(await waitDeliveredByText(page, text, 25000));
    result.details.serverTurn = await readBackUserTurn(sessionId, turnId, text);
    result.details.requestStreamFile = await captureRequestStream('restart-unhanded', turnId);
    verifySingleReceipt(result, text);
    result.details.receiptExplanation =
      'The independent reader saw the stored user turn before SIGKILL. Initialization never released, and the agent first recorded this prompt after daemon restart.';
    if (Date.parse(result.agentReceivedAt) < Date.parse(result.details.stop.exitedAt)) {
      throw new Error('unhanded message was recorded before the killed daemon exited');
    }
    await shot(page, '064-unhanded-after-restart');
    result.evidence = ['agent/request.jsonl', 'logs/cli.log', result.details.requestStreamFile,
      'shots/064-unhanded-before-crash.png', 'shots/064-unhanded-after-restart.png'];
  } finally {
    await fsp.rm(initPath, { force: true });
    await releaseControl(marker);
    result.copies = promptReceipts(text).length;
  }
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
    await restartCurrentCli();
    await sleep(2000);
    await armDeliveredTimer(page, text);
    await armIntermediateTimer(page, text);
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

let legacyTarget;
const legacyAgentName = 'WF Legacy Msg Request';
await scenario('legacy-cli-compatibility', async (result) => {
  result.details.revision = LEGACY_CLI_REVISION;
  result.details.sends = [];
  result.evidence = ['agent/request.jsonl', 'logs/cli.log', 'logs/legacy-build.log', 'logs/proxy-events.jsonl'];
  const entry = await buildLegacyCli(root, dirs.runtime, logFile('legacy-build.log'));
  const legacy = await makeCliTarget('legacy', entry, 'WF legacy delivery check');
  legacyTarget = legacy;
  await stopCli(cliChild);
  const legacyChild = await startCli(legacy);
  try {
    await registerAgent(legacyAgentName, 'request', legacy);
    const sessionId = await seedSession(legacyAgentName, 'legacy', legacy);
    for (let index = 1; index <= 3; index++) {
      const marker = `${runId}-legacy-${index}`;
      const text = `WFHOLD ${marker}`;
      const send = { sentText: text, pass: false };
      result.details.sends.push(send);
      try {
        await openSession(page, sessionId);
        await armIntermediateTimer(page, text);
        await armDeliveredTimer(page, text);
        // Keep the browser's durable meta pointer off the server until the
        // prompt reaches the legacy agent. The old CLI must act on its real
        // RPC offer, even if the user entry itself has already synced.
        gates.holdPhoneMetaWrites = true;
        const gateClosedAt = Date.now();
        const sentAt = await sendMessage(page, text);
        const turnId = await requireTurnId(page, text);
        const { records: [receipt] } = await waitForPrompt(text);
        send.turnId = turnId;
        send.agentReceivedAt = receipt.ts;
        send.receivedText = receipt.text;
        await waitUntil(() => {
          send.ack = rpcEvent('rpc_response_append', turnId);
          return send.ack;
        }, 5000, 'legacy CLI dispatch ACK');
        const disposition = send.ack && parseJsonLine(send.ack.snippet, '"result"')?.result;
        if (disposition?.accepted !== true || disposition.disposition !== 'accepted') {
          throw new Error(`old daemon did not accept the turn through its RPC stash: ${send.ack?.snippet}`);
        }
        send.cliAcceptedAt = send.ack.ts;
        await waitUntil(() => {
          send.metaWriteHeld = readProxyEvents().find((event) =>
            event.event === 'phone_meta_write_held' && Date.parse(event.ts) >= gateClosedAt);
          return send.metaWriteHeld;
        }, 5000, 'legacy fast-path send also attempted a durable pointer write');
        gates.holdPhoneMetaWrites = false;
        releaseHeldStreams();
        const group = turnGroup(page, turnId);
        send.uiDeliveredAt = iso(await waitDeliveredByText(page, text, 20000));
        // Keep each prompt open beyond the normal 15s confirmation
        // timeout so a transient checkmark cannot conceal a late failure.
        await sleep(Math.max(0, sentAt + 16000 - Date.now()));
        send.failureShownAt = await page.evaluate(() => window.__wfSendFailureAt);
        if (send.failureShownAt || await readIntermediateTime(page) || await acceptedStatus(group).isVisible() ||
          await failureStatus(group).isVisible() || await retryButton(group).isVisible() ||
          !await deliveredCheck(group).isVisible() || promptResponse(receipt)) {
          throw new Error('legacy running turn lost its checkmark, acquired a resend action, or entered the new handoff state');
        }
        send.serverTurn = await readBackUserTurn(sessionId, turnId, text);
        send.requestStreamFile = await captureRequestStream(`legacy-${index}`, turnId);
        const screenshot = `09${index}-legacy-running`;
        await shot(page, screenshot);
        await releaseControl(marker);
        await waitUntil(() => promptResponse(receipt), 15000, 'legacy prompt completed');
        verifySingleReceipt(send, text);
        result.evidence.push(send.requestStreamFile, `shots/${screenshot}.png`);
        send.pass = true;
      } catch (error) {
        send.error = String(error?.stack ?? error);
        await shot(page, `09${index}-legacy-failed`);
      } finally {
        gates.holdPhoneMetaWrites = false;
        releaseHeldStreams();
        await releaseControl(marker);
        send.copies = promptReceipts(text).length;
      }
    }
    for (const send of result.details.sends) send.copies = promptReceipts(send.sentText).length;
    if (result.details.sends.filter((send) => send.pass && send.copies === 1).length !== 3) {
      throw new Error('legacy CLI compatibility did not pass all three sends');
    }
  } finally {
    if (isRunning(legacyChild)) await stopCli(legacyChild);
  }
});


const withFixtureRoom = async (sessionId, inspect) => {
  const load = (name) => import(pathToFileURL(requireFromComponents.resolve(name).replace(/\.cjs$/, '.js')).href);
  const [{ LoroRepo }, { StreamsTransportAdapter }, { streamsSnapshotCodec }] = await Promise.all([
    load('loro-repo'),
    load('loro-repo/transport/streams'),
    import('../../../packages/shared/src/streams-snapshot-codec.ts'),
  ]);
  const repo = await LoroRepo.create({});
  const docId = `session-${sessionId}`;
  try {
    await repo.addTransport('streams', new StreamsTransportAdapter({
      baseUrl: cliOrigin,
      bucketId: 'lody',
      metaStreamId: 'lw_local:meta',
      docStreamId: (id) => id === docId ? `lw_local:s:${sessionId}` : id,
      auth: () => undefined,
      snapshotCodec: streamsSnapshotCodec,
      persistence: { mode: 'ephemeral' },
    }));
    const sync = async () => {
      const synced = await repo.sync({ scope: 'doc', docIds: [docId] });
      if (!synced.ok) throw new Error(`fixture room sync failed for ${sessionId}`);
    };
    await sync();
    const lease = await repo.acquireDoc(docId);
    try {
      return await inspect(lease.doc, sync);
    } finally {
      await lease.release();
    }
  } finally {
    await repo.destroy();
  }
};

const waitForStoredTurn = (sessionId, turnId, matches) =>
  withFixtureRoom(sessionId, async (doc, sync) => {
    let row;
    await waitUntil(async () => {
      await sync();
      row = doc.getList('history').toJSON().find((entry) => entry.id === turnId);
      return row && matches(row);
    }, 12000, `server history for ${turnId} (match expected state)`);
    return row;
  });

const assertReloadedReceipt = async (text, turnId, screenshot) => {
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
  await composerOf(page).waitFor({ state: 'visible', timeout: 30000 });
  const group = turnGroup(page, turnId);
  await deliveredCheck(group).waitFor({ state: 'visible', timeout: 10000 });
  if (await failureStatus(group).isVisible() || await retryButton(group).isVisible() ||
      await requireTurnId(page, text) !== turnId) {
    throw new Error(`reloaded history offered a resend or changed the turn for ${text}`);
  }
  await shot(page, screenshot);
};

await scenario('historical-terminal-rows-current-cli', async (result) => {
  if (!isRunning(cliChild)) cliChild = await startCli();
  const sessionId = await seedSession(agentNameRequest, 'historical-terminal');
  const rows = [
    ...['handled', 'failed', 'canceled'].map((status) => ({
      id: randomUUID(), text: `WF historical ${status} ${runId}`, status,
    })),
    {
      id: randomUUID(),
      text: `WF historical deferred handled ${runId}`,
      status: 'handled',
      dispatchDeferred: true,
    },
  ];
  await withFixtureRoom(sessionId, async (doc, sync) => {
    const { LoroMap, LoroList, LoroText } = requireFromComponents('loro-crdt');
    const history = doc.getList('history');
    for (const row of rows) {
      const turn = history.insertContainer(history.length, new LoroMap());
      turn.set('id', row.id);
      turn.set('role', 'user');
      turn.set('timestamp', iso(Date.now()));
      turn.set('userId', 'local:owner');
      turn.set('status', row.status);
      turn.set('read', true);
      if (row.dispatchDeferred) turn.set('dispatchDeferred', true);
      turn.set('fileDiff', []);
      turn.set('finished', true);
      const item = turn.setContainer('items', new LoroList()).insertContainer(0, new LoroMap());
      item.set('type', 'text');
      item.setContainer('text', new LoroText()).insert(0, row.text);
    }
    doc.commit();
    await sync();
  });
  await openSession(page, sessionId);
  result.details.rows = [];
  for (const row of rows) {
    const shotName = row.dispatchDeferred
      ? `100-historical-deferred-${row.status}`
      : `100-historical-${row.status}`;
    await assertReloadedReceipt(row.text, row.id, shotName);
    const stored = await waitForStoredTurn(sessionId, row.id, (entry) => entry.status === row.status);
    if (stored.promptDelivery !== undefined || promptReceipts(row.text).length !== 0 ||
        Boolean(stored.dispatchDeferred) !== Boolean(row.dispatchDeferred)) {
      throw new Error(`historical ${row.status} was rewritten or dispatched`);
    }
    const group = turnGroup(page, row.id);
    if (await sendingMark(group).count()) {
      throw new Error(`historical ${row.text} rendered as still sending`);
    }
    result.details.rows.push({ ...row, deliveredAfterReload: true });
    result.evidence.push(`shots/${shotName}.png`);
  }
});

const replaceCli = async (child, target, extraEnv = {}) => {
  if (isRunning(child)) await stopCli(child);
  return startCli(target, extraEnv);
};

const withLegacyDaemon = async (callback) => {
  if (!legacyTarget) throw new Error('previous legacy CLI build did not complete');
  if (isRunning(cliChild)) await stopCli(cliChild);
  const legacyChild = await startCli(legacyTarget);
  try {
    return await callback(legacyChild);
  } finally {
    if (isRunning(legacyChild)) await stopCli(legacyChild);
  }
};

await scenario('legacy-terminal-receipt-after-reload', async (result) => {
  result.details.revision = LEGACY_CLI_REVISION;
  result.details.cases = [];
  result.evidence = ['agent/request.jsonl', 'logs/cli.log', 'logs/proxy-events.jsonl'];
  await withLegacyDaemon(async () => {
    const sessionId = await seedSession(legacyAgentName, 'legacy-terminal', legacyTarget);
    for (const mode of ['cancel', 'agent-error', 'timeout-finish-cancel']) {
      const marker = `${runId}-legacy-${mode}`;
      const text = `${mode === 'agent-error' ? 'WFPOSTFAIL' : 'WFHOLD'} ${marker}`;
      const outcome = { mode, sentText: text, pass: false };
      result.details.cases.push(outcome);
      try {
        await openSession(page, sessionId);
        if (mode === 'timeout-finish-cancel') {
          gates.swallowRpcResponses = true;
          gates.holdSessionDocReads = true;
          cutSessionRoomSockets();
        }
        const startedAt = await sendMessage(page, text);
        const turnId = await requireTurnId(page, text);
        const { records: [receipt] } = await waitForPrompt(text);
        outcome.turnId = turnId;
        if (promptResponse(receipt)) throw new Error('agent returned before the test released its prompt');
        const expected = mode === 'cancel' ? 'canceled' : mode === 'agent-error' ? 'failed' : 'handled';
        let timeoutSnapshot;
        if (mode === 'cancel') {
          await page.getByRole('button', { name: /^(停止|Stop)$/ }).click({ timeout: 15000 });
          await waitUntil(() => readProxyEvents().some((event) =>
            event.event === 'cancel_request' && event.snippet?.includes(sessionId) &&
            Date.parse(event.ts) >= startedAt), 5000, 'phone stop while the legacy prompt is outstanding');
        } else if (mode === 'timeout-finish-cancel') {
          outcome.failureStatus = await requireFailureReason(
            page, turnId, /^没发出去\s*[·：:]?\s*等待送达确认超时[。.]?$/
          );
          timeoutSnapshot = await page.evaluate(() => localStorage.getItem('lody-session-send-failures'));
          if (!timeoutSnapshot?.includes(turnId)) throw new Error('observed timeout was not stored');
          if (!rpcEvent('rpc_response_swallowed', turnId)) throw new Error('missing swallowed legacy ACK');
          await shot(page, '101-legacy-timeout-before-prompt-return');
          // Let the held pending row and assistant activity finish syncing
          // while the legacy prompt still cannot return.
          gates.swallowRpcResponses = false;
          gates.holdSessionDocReads = false;
          releaseHeldStreams();
          await waitForStoredTurn(sessionId, turnId, () => true);
          const assistant = await waitForStoredTurn(
            sessionId, `assistant:${turnId}`, (entry) => entry.role === 'assistant'
          );
          outcome.assistantObservedAt = iso(Date.now());
          outcome.assistantTurnId = assistant.id;
        }
        if (mode !== 'cancel') {
          await releaseControl(marker);
          await waitUntil(() => promptResponse(receipt), 12000, `legacy prompt response ${mode}`);
          outcome.promptResponse = promptResponse(receipt);
        }
        outcome.server = await waitForStoredTurn(sessionId, turnId, (entry) => entry.status === expected);
        if (outcome.server.promptDelivery !== undefined) throw new Error('legacy CLI unexpectedly wrote a new receipt');
        if (mode === 'timeout-finish-cancel') {
          const canceled = await runCli(['session', 'cancel', sessionId, '--json'], { target: legacyTarget, timeoutMs: 12000 });
          outcome.cancelAfterFinish = parseJsonLine(canceled.stdout);
          if (outcome.cancelAfterFinish?.alreadyStopped !== true) throw new Error('completed legacy turn was still active');
        }
        gates.swallowRpcResponses = false;
        gates.holdSessionDocReads = false;
        releaseHeldStreams();
        if (timeoutSnapshot) {
          // Replay the exact saved timeout so the reload also covers stale client storage.
          await page.evaluate((snapshot) => localStorage.setItem('lody-session-send-failures', snapshot), timeoutSnapshot);
        }
        const screenshot = `101-legacy-${mode}-reloaded`;
        await assertReloadedReceipt(text, turnId, screenshot);
        verifySingleReceipt(outcome, text);
        result.evidence.push(`shots/${screenshot}.png`);
        outcome.pass = true;
      } catch (error) {
        outcome.error = String(error?.stack ?? error);
        await shot(page, `101-legacy-${mode}-failure`);
      } finally {
        await releaseControl(marker);
        gates.swallowRpcResponses = false;
        gates.holdSessionDocReads = false;
        releaseHeldStreams();
      }
    }
    if (!result.details.cases.every((entry) => entry.pass)) {
      throw new Error('legacy terminal reload failed: ' + JSON.stringify(result.details.cases.filter((entry) => !entry.pass)));
    }
  });
});

const prepareDeferredResend = async (result, sessionId, text, name, releasePage) => {
  result.sentText = text;
  await openSession(page, sessionId);
  if (releasePage) await openSession(releasePage, sessionId, { origin: releaseWebOrigin });
  await setPhoneOffline(page, true);
  await armDeliveredTimer(page, text);
  await sendMessage(page, text);
  const turnId = await requireTurnId(page, text);
  const group = turnGroup(page, turnId);
  result.details.failureStatus = await requireFailureReason(page, turnId, /^没发出去\s*[·：:]?\s*连接不可用[。.]?$/);
  if (promptReceipts(text).length !== 0 || await deliveredCheck(group).isVisible()) {
    throw new Error('offline phone dispatched or acknowledged before reconnect');
  }
  const offlineShot = `${name}-offline-failure`;
  await shot(page, offlineShot);
  result.evidence.push(`shots/${offlineShot}.png`);
  await setPhoneOffline(page, false);
  if (releasePage) {
    if (await requireTurnId(releasePage, text) !== turnId) throw new Error('release web saw a different turn');
    const oldGroup = turnGroup(releasePage, turnId);
    await oldGroup.waitFor({ state: 'visible', timeout: 10000 });
    const releaseShot = `${name}-release-web-before-retry`;
    await shot(releasePage, releaseShot);
    result.evidence.push(`shots/${releaseShot}.png`);
    if (await deliveredCheck(oldGroup).isVisible()) throw new Error('release web showed a check before retry');
  }
  result.details.beforeRetry = await waitForStoredTurn(sessionId, turnId, () => true);
  const { status, read, dispatchDeferred } = result.details.beforeRetry;
  if (status !== undefined || read !== undefined || !dispatchDeferred) {
    throw new Error('deferred send exposed a legacy lifecycle state before explicit retry');
  }
  if (promptReceipts(text).length !== 0 || rpcEvent('dispatch_turn_request', turnId)) {
    throw new Error('daemon dispatched before explicit retry');
  }
  return { group, turnId };
};

const verifyDeferredResend = async (result, { sessionId, marker, name, legacy, releasePage, restartDaemon }) => {
  const text = `WFHOLD ${marker}`;
  const initMarker = `${marker}-initialize`;
  const fault = path.join(dirs.control, 'initialize-fault');
  try {
    let { group, turnId } = await prepareDeferredResend(result, sessionId, text, name, releasePage);
    // A warm agent has already finished initialize, so a resend is only a
    // prompt and the hold never fires. Restart after the parked-row checks
    // when the caller asks, then hold that fresh process.
    if (restartDaemon) {
      await restartDaemon();
      await openSession(page, sessionId);
      group = turnGroup(page, turnId);
      // openSession replaces the document, so the timer armed before the
      // restart no longer observes the delivered mark.
      await armDeliveredTimer(page, text);
    }
    const holdInitialize = !legacy || Boolean(restartDaemon);
    if (holdInitialize) {
      await fsp.writeFile(fault, JSON.stringify({ kind: 'hold', marker: initMarker }));
    }
    if (legacy) {
      // Keep the phone's document behind the live RPC path until we prove
      // the old ACK alone cannot paint a check.
      gates.holdSessionDocReads = true;
      cutSessionRoomSockets();
    }
    const retry = retryButton(group);
    await retry.waitFor({ state: 'visible', timeout: 10000 });
    await tapResendThreeTimes(page, retry, result);
    if (holdInitialize) {
      result.details.initializationBlocked = await waitForFault('initialize_blocked', initMarker, 'agent');
    }
    await waitUntil(() => rpcEvent('rpc_response_append', turnId), 8000, 'resend received a dispatch response');
    const ack = rpcEvent('rpc_response_append', turnId);
    if (parseJsonLine(ack?.snippet ?? '', '"result"')?.result?.accepted !== true) {
      throw new Error('resend did not receive an accepted dispatch ACK');
    }
    result.cliAcceptedAt = ack.ts;
    await waitForPageQueueAck(group, legacy);
    result.details.receiptsAtAck = promptReceipts(text).length;
    if (result.details.receiptsAtAck !== 0) {
      throw new Error('queue ACK already had an agent copy');
    }
    if (await readDeliveredTime(page) || await deliveredCheck(group).isVisible()) {
      throw new Error('dispatch ACK lit the checkmark before the phone had execution evidence');
    }
    if (legacy) {
      await releaseControl(initMarker);
      result.details.claimWhilePhoneSyncHeld = await waitForStoredTurn(
        sessionId, turnId, (entry) => entry.status === 'processing'
      );
      if (await readDeliveredTime(page) || await deliveredCheck(group).isVisible()) {
        throw new Error('legacy processing lit the check while the phone document was held');
      }
    } else {
      result.details.beforeProcessing = await waitForStoredTurn(
        sessionId, turnId, (entry) => entry.status === 'pending' && entry.read === false
      );
      const before = result.details.beforeProcessing;
      if (before.promptDelivery || promptReceipts(text).length !== 0) {
        throw new Error('modern pre-processing hold already exposed execution evidence');
      }
    }
    const ackShot = `${name}-ack-before-processing`;
    await shot(page, ackShot);
    result.evidence.push(`shots/${ackShot}.png`);

    gates.holdSessionDocReads = false;
    releaseHeldStreams();
    await releaseControl(initMarker);
    const { records: [receipt] } = await waitForPrompt(text);
    await waitUntil(() => readDeliveredTime(page), 25000, 'resend delivery icon');
    const deliveredAt = await readDeliveredTime(page);
    result.uiDeliveredAt = iso(deliveredAt);
    result.details.atFirstCheck = await page.evaluate(() => window.__wfDeliveredEntryState ?? null);
    result.details.processing = await waitForStoredTurn(sessionId, turnId, (entry) => entry.status === 'processing');
    const expectedReceipt = legacy ? null : 'sent';
    if (result.details.atFirstCheck?.id !== turnId ||
        result.details.atFirstCheck.status !== 'processing' ||
        result.details.atFirstCheck.promptDelivery !== expectedReceipt ||
        (result.details.processing.promptDelivery ?? null) !== expectedReceipt || promptResponse(receipt)) {
      throw new Error(`checkmark lacked the required processing evidence: ${JSON.stringify(result.details.atFirstCheck)}`);
    }
    if (!legacy && deliveredAt <= Date.parse(receipt.ts)) {
      throw new Error('receipt-aware retry did not display delivery after agent receipt');
    }
    const processingShot = `${name}-delivered-while-processing`;
    await shot(page, processingShot);
    result.evidence.push(`shots/${processingShot}.png`);
    await releaseControl(marker);
    await waitForStoredTurn(sessionId, turnId, (entry) => entry.status === 'handled');
    result.details.serverTurn = await readBackUserTurn(sessionId, turnId, text);
    if (await failureStatus(group).isVisible() || await retryButton(group).isVisible()) {
      throw new Error('retry still offered resend after delivery');
    }
    verifySingleReceipt(result, text);
    const doneShot = `${name}-delivered`;
    await shot(page, doneShot);
    result.evidence.push(`shots/${doneShot}.png`);
    return { text, turnId };
  } finally {
    gates.holdSessionDocReads = false;
    releaseHeldStreams();
    await releaseControl(initMarker);
    await releaseControl(marker);
    await fsp.rm(fault, { force: true });
  }
};

await scenario('deferred-send-release-web-and-legacy-cli', async (result) => {
  const release = await buildReleaseWeb(root, dirs.runtime, logFile('release-web-build.log'));
  releaseWebDist = release.dist;
  result.details.webRevision = release.revision;
  result.details.cliRevision = LEGACY_CLI_REVISION;
  result.evidence = ['logs/release-web-build.log', 'agent/request.jsonl', 'logs/proxy-events.jsonl'];
  await withLegacyDaemon(async (legacyChild) => {
    const sessionId = await seedSession(legacyAgentName, 'legacy-offline-retry', legacyTarget);
    const releasePage = await newPhonePage(releaseWebOrigin);
    let active = legacyChild;
    try {
      await verifyDeferredResend(result, {
        sessionId, marker: `${runId}-legacy-offline`, name: '102-legacy-retry', legacy: true, releasePage,
        restartDaemon: async () => {
          active = await replaceCli(active, legacyTarget);
        },
      });
    } finally {
      await releasePage.context().close();
      if (active !== legacyChild && isRunning(active)) await stopCli(active);
    }
  });
});

await scenario('deferred-send-current-cli', async (result) => {
  result.evidence = ['agent/request.jsonl', 'logs/proxy-events.jsonl'];
  const sessionId = await seedSession(agentNameRequest, 'current-offline-retry');
  await restartCurrentCli();
  await verifyDeferredResend(result, {
    sessionId, marker: `${runId}-current-offline`, name: '103-current-retry', legacy: false,
  });
});

await scenario('legacy-processing-after-interruption', async (result) => {
  result.details.cliRevision = LEGACY_CLI_REVISION;
  result.evidence = ['agent/request.jsonl', 'logs/cli.log', 'logs/proxy-events.jsonl'];
  await withLegacyDaemon(async (legacyChild) => {
    if (!releaseWebDist) throw new Error('release comparison build was not available');
    const sessionId = await seedSession(legacyAgentName, 'legacy-processing-interruption', legacyTarget);
    const marker = `${runId}-legacy-processing-interruption`;
    const text = `WFHOLD ${marker}`;
    const releasePage = await newPhonePage(releaseWebOrigin);
    let restarted;
    try {
      const { turnId } = await prepareDeferredResend(result, sessionId, text, '104-legacy-processing-interruption', releasePage);
      await tapResendThreeTimes(page, retryButton(turnGroup(page, turnId)), result);
      const { records: [receipt] } = await waitForPrompt(text);
      result.agentReceivedAt = receipt.ts;
      result.receivedText = receipt.text;
      await waitForStoredTurn(sessionId, turnId, (entry) => entry.status === 'processing');
      await waitDeliveredByText(page, text, 15000);
      if (promptResponse(receipt) || promptReceipts(text).length !== 1) {
        throw new Error('interruption was not poised during the first prompt');
      }
      result.details.stop = await stopCli(legacyChild, 'SIGKILL');
      if (result.details.stop.signal !== 'SIGKILL' || promptResponse(receipt)) {
        throw new Error('legacy daemon did not exit during the outstanding prompt');
      }
      const stopped = await waitForStoredTurn(sessionId, turnId, (entry) => entry.status === 'processing');
      result.details.whileStopped = { status: stopped.status, copies: promptReceipts(text).length };
      restarted = await startCli(legacyTarget);
      await openSession(page, sessionId);
      await openSession(releasePage, sessionId, { origin: releaseWebOrigin });
      await requireTurnId(page, text);
      await requireTurnId(releasePage, text);
      const row = await waitForStoredTurn(sessionId, turnId, () => true);
      result.details.afterRestart = {
        status: row.status ?? null,
        promptDelivery: row.promptDelivery ?? null,
        copies: promptReceipts(text).length,
        newWebDelivered: await deliveredCheck(turnGroup(page, turnId)).isVisible(),
        newWebRetry: await retryButton(turnGroup(page, turnId)).isVisible(),
        releaseWebDelivered: await deliveredCheck(turnGroup(releasePage, turnId)).isVisible(),
        sampledAt: iso(Date.now()),
      };
      if (result.details.afterRestart.newWebDelivered !== result.details.afterRestart.releaseWebDelivered) {
        throw new Error('legacy interruption displayed differently from release web');
      }
      result.copies = result.details.afterRestart.copies;
      await shot(page, '104-legacy-processing-after-restart');
      await shot(releasePage, '104-release-web-processing-after-restart');
      result.evidence.push('shots/104-legacy-processing-after-restart.png', 'shots/104-release-web-processing-after-restart.png');
    } finally {
      await releaseControl(marker);
      await releasePage.context().close();
      if (isRunning(restarted)) await stopCli(restarted);
    }
  });
});

const withMetaRepo = async (inspect) => {
  const load = (name) => import(pathToFileURL(requireFromComponents.resolve(name).replace(/\.cjs$/, '.js')).href);
  const [{ LoroRepo }, { StreamsTransportAdapter }, { streamsSnapshotCodec }] = await Promise.all([
    load('loro-repo'),
    load('loro-repo/transport/streams'),
    import('../../../packages/shared/src/streams-snapshot-codec.ts'),
  ]);
  const repo = await LoroRepo.create({});
  try {
    await repo.addTransport('streams', new StreamsTransportAdapter({
      baseUrl: cliOrigin,
      bucketId: 'lody',
      metaStreamId: 'lw_local:meta',
      docStreamId: (id) => id,
      auth: () => undefined,
      // lw_local:meta stores a zstd snapshot. Session sync already passes this
      // codec; without it meta sync throws internal_error and the capability
      // bit is never readable.
      snapshotCodec: streamsSnapshotCodec,
      persistence: { mode: 'ephemeral' },
    }));
    return await inspect(repo);
  } finally {
    await repo.destroy();
  }
};

const waitForPromptDeliveryCapability = async (sessionId) => {
  const deadline = Date.now() + 20000;
  let last = null;
  let lastError = null;
  // The upgraded process can refuse the first meta sync while it is still
  // opening its streams room. A new repo each attempt avoids a poisoned client.
  for (;;) {
    try {
      const machine = await withMetaRepo(async (repo) => {
        const synced = await repo.sync({ scope: 'meta' });
        if (!synced.ok) throw new Error('machine meta sync failed');
        const sessionMeta = (await repo.getDocMeta(`session-${sessionId}`))?.meta;
        const machineId = sessionMeta?.machineId;
        return machineId ? (await repo.getDocMeta(`machine-${machineId}`))?.meta ?? null : null;
      });
      last = machine;
      lastError = null;
      if (machine?.protocolCapabilities?.sessionPromptDelivery) return;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() > deadline) {
      const reason = lastError ? String(lastError.message ?? lastError) : JSON.stringify(last?.protocolCapabilities ?? null);
      throw new Error(`upgraded executor did not advertise sessionPromptDelivery: ${reason}`);
    }
    await sleep(400);
  }
};

let legacyInitRestartCopies = null;

await scenario('legacy-resend-then-upgraded-cli', async (result) => {
  result.details.cliRevision = LEGACY_CLI_REVISION;
  result.evidence = ['agent/request.jsonl', 'logs/proxy-events.jsonl'];
  await withLegacyDaemon(async (legacyChild) => {
    const sessionId = await seedSession(legacyAgentName, 'legacy-then-upgrade', legacyTarget);
    let active = legacyChild;
    let upgradedChild;
    try {
      const finished = await verifyDeferredResend(result, {
        sessionId,
        marker: `${runId}-legacy-then-upgrade`,
        name: '105-legacy-then-upgrade',
        legacy: true,
        restartDaemon: async () => {
          active = await replaceCli(active, legacyTarget);
        },
      });
      if (isRunning(active)) await stopCli(active);
      const upgraded = { ...legacyTarget, label: 'upgraded', entry: currentCli.entry };
      upgradedChild = await startCli(upgraded);
      await waitForPromptDeliveryCapability(sessionId);
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
      await openSession(page, sessionId);
      const group = turnGroup(page, finished.turnId);
      await deliveredCheck(group).waitFor({ state: 'visible', timeout: 15000 });
      if (await sendingMark(group).count() || await failureStatus(group).isVisible() ||
          await retryButton(group).isVisible()) {
        throw new Error('upgraded executor redrew the legacy resend as sending or offered a resend');
      }
      if (promptReceipts(finished.text).length !== 1) {
        throw new Error(`upgrade changed the agent copy count: ${promptReceipts(finished.text).length}`);
      }
      const stored = await waitForStoredTurn(sessionId, finished.turnId, () => true);
      if (stored.promptDelivery !== undefined || stored.status !== 'handled' || !stored.dispatchDeferred) {
        throw new Error(`upgrade rewrote the legacy row: ${JSON.stringify({
          status: stored.status ?? null,
          promptDelivery: stored.promptDelivery ?? null,
          dispatchDeferred: stored.dispatchDeferred ?? null,
        })}`);
      }
      result.copies = 1;
      await shot(page, '105-upgraded-still-delivered');
      result.evidence.push('shots/105-upgraded-still-delivered.png');
    } finally {
      if (upgradedChild && isRunning(upgradedChild)) await stopCli(upgradedChild);
      else if (active !== legacyChild && isRunning(active)) await stopCli(active);
    }
  });
});

await scenario('deferred-resend-restart-during-init', async (result) => {
  result.evidence = ['agent/request.jsonl', 'logs/proxy-events.jsonl'];
  if (!isRunning(cliChild)) cliChild = await startCli();
  const sessionId = await seedSession(agentNameRequest, 'resend-restart-init');
  const marker = `${runId}-resend-restart-init`;
  const text = `WFHOLD ${marker}`;
  const initMarker = `${marker}-initialize`;
  const fault = path.join(dirs.control, 'initialize-fault');
  try {
    const prepared = await prepareDeferredResend(result, sessionId, text, '106-resend-restart-init');
    const turnId = prepared.turnId;
    if (isRunning(cliChild)) await stopCli(cliChild);
    await fsp.writeFile(fault, JSON.stringify({ kind: 'hold', marker: initMarker }));
    cliChild = await startCli();
    await openSession(page, sessionId);
    const group = turnGroup(page, turnId);
    await tapResendThreeTimes(page, retryButton(group), result);
    await waitForFault('initialize_blocked', initMarker, 'agent');
    await waitUntil(() => {
      const ack = rpcEvent('rpc_response_append', turnId);
      return parseJsonLine(ack?.snippet ?? '', '"result"')?.result?.accepted === true;
    }, 8000, 'restart scenario queue ACK');
    await waitForPageQueueAck(group, false);
    if (promptReceipts(text).length !== 0) throw new Error('init hold already delivered a prompt');
    const pending = await waitForStoredTurn(
      sessionId, turnId, (entry) => entry.status === 'pending' && entry.read === false
    );
    if (pending.promptDelivery) throw new Error('durable resend claim carried a receipt');
    await stopCli(cliChild, 'SIGKILL');
    await fsp.rm(fault, { force: true });
    cliChild = await startCli();
    await openSession(page, sessionId);
    const { records: [receipt] } = await waitForPrompt(text);
    await waitDeliveredByText(page, text, 30000);
    await releaseControl(marker);
    await waitUntil(() => promptResponse(receipt), 15000, 'restarted prompt finished');
    verifySingleReceipt(result, text);
    const stored = await waitForStoredTurn(sessionId, turnId, (entry) => entry.status === 'handled');
    if (stored.promptDelivery !== 'sent') throw new Error('restarted turn did not record the agent receipt');
    const groupAfter = turnGroup(page, turnId);
    if (await failureStatus(groupAfter).isVisible() || await retryButton(groupAfter).isVisible() ||
        await sendingMark(groupAfter).count()) {
      throw new Error('restarted turn still offered a resend or stayed on sending');
    }
    await shot(page, '106-restarted-during-init');
    result.evidence.push('shots/106-restarted-during-init.png');
  } finally {
    await releaseControl(marker);
    await fsp.rm(fault, { force: true });
  }
});

await scenario('deferred-resend-legacy-restart-during-init', async (result) => {
  result.details.cliRevision = LEGACY_CLI_REVISION;
  result.evidence = ['agent/request.jsonl', 'logs/proxy-events.jsonl'];
  await withLegacyDaemon(async (legacyChild) => {
    const sessionId = await seedSession(legacyAgentName, 'legacy-resend-restart-init', legacyTarget);
    const marker = `${runId}-legacy-resend-restart-init`;
    const text = `WFHOLD ${marker}`;
    const initMarker = `${marker}-initialize`;
    const fault = path.join(dirs.control, 'initialize-fault');
    let restarted;
    try {
      const prepared = await prepareDeferredResend(
        result, sessionId, text, '107-legacy-resend-restart-init'
      );
      const turnId = prepared.turnId;
      if (isRunning(legacyChild)) await stopCli(legacyChild);
      await fsp.writeFile(fault, JSON.stringify({ kind: 'hold', marker: initMarker }));
      restarted = await startCli(legacyTarget);
      await openSession(page, sessionId);
      const group = turnGroup(page, turnId);
      await tapResendThreeTimes(page, retryButton(group), result);
      await waitForFault('initialize_blocked', initMarker, 'agent');
      await waitUntil(() => {
        const ack = rpcEvent('rpc_response_append', turnId);
        return parseJsonLine(ack?.snippet ?? '', '"result"')?.result?.accepted === true;
      }, 8000, 'legacy restart scenario queue ACK');
      await waitForPageQueueAck(group, true);
      if (promptReceipts(text).length !== 0) throw new Error('legacy init hold already delivered a prompt');
      await waitForStoredTurn(
        sessionId, turnId, (entry) => entry.status === 'pending' && entry.read === false
      );
      await stopCli(restarted, 'SIGKILL');
      await fsp.rm(fault, { force: true });
      restarted = await startCli(legacyTarget);
      await openSession(page, sessionId);
      await waitForPrompt(text);
      await releaseControl(marker);
      await waitDeliveredByText(page, text, 30000);
      const copies = promptReceipts(text).length;
      legacyInitRestartCopies = copies;
      result.copies = copies;
      result.details.copies = copies;
      if (copies < 1 || copies > 2) throw new Error(`legacy restart during init produced ${copies} copies`);
      const groupAfter = turnGroup(page, turnId);
      if (!await deliveredCheck(groupAfter).isVisible() || await failureStatus(groupAfter).isVisible() ||
          await retryButton(groupAfter).isVisible()) {
        throw new Error('legacy restart did not reach a check without a resend');
      }
      await shot(page, '107-legacy-restart-during-init');
      result.evidence.push('shots/107-legacy-restart-during-init.png');
    } finally {
      await releaseControl(marker);
      await fsp.rm(fault, { force: true });
      if (isRunning(restarted)) await stopCli(restarted);
    }
  });
});

await scenario('deferred-resend-outlives-stash', async (result) => {
  result.evidence = ['agent/request.jsonl', 'logs/proxy-events.jsonl'];
  if (isRunning(cliChild)) await stopCli(cliChild);
  cliChild = await startCli(currentCli, { LODY_RPC_TURN_STASH_TTL_MS: '1500' });
  const sessionId = await seedSession(agentNameRequest, 'stash-ttl');
  const blocker = `${runId}-stash-blocker`;
  const blockerText = `WFHOLD ${blocker}`;
  const deferredMarker = `${runId}-stash-deferred`;
  const deferredText = `WFHOLD ${deferredMarker}`;
  try {
    await openSession(page, sessionId);
    await setPhoneOffline(page, true);
    await sendMessage(page, deferredText);
    const deferredId = await requireTurnId(page, deferredText);
    result.details.failureStatus = await requireFailureReason(
      page, deferredId, /^没发出去\s*[·：:]?\s*连接不可用[。.]?$/
    );
    await setPhoneOffline(page, false);
    const before = await waitForStoredTurn(sessionId, deferredId, () => true);
    if (before.status !== undefined || before.read !== undefined || !before.dispatchDeferred ||
        promptReceipts(deferredText).length !== 0) {
      throw new Error('deferred row was visible to dispatch before resend');
    }
    await sendMessage(page, blockerText);
    const { records: [blockerReceipt] } = await waitForPrompt(blockerText);
    if (promptResponse(blockerReceipt) || promptReceipts(deferredText).length !== 0) {
      throw new Error('blocker was not the only running turn');
    }
    await armDeliveredTimer(page, deferredText);
    const group = turnGroup(page, deferredId);
    await tapResendThreeTimes(page, retryButton(group), result);
    await waitUntil(() => {
      const ack = rpcEvent('rpc_response_append', deferredId);
      return parseJsonLine(ack?.snippet ?? '', '"result"')?.result?.accepted === true;
    }, 8000, 'stash-window resend ACK');
    await waitForPageQueueAck(group, false);
    await waitForStoredTurn(
      sessionId, deferredId, (entry) => entry.status === 'pending' && entry.read === false
    );
    await sleep(2500);
    if (promptResponse(blockerReceipt) || promptReceipts(deferredText).length !== 0) {
      throw new Error('deferred resend ran before the blocker ended and the stash expired');
    }
    await releaseControl(blocker);
    await waitUntil(() => promptResponse(blockerReceipt), 15000, 'blocker finished');
    const { records: [receipt] } = await waitForPrompt(deferredText);
    await waitDeliveredByText(page, deferredText, 30000);
    await releaseControl(deferredMarker);
    await waitUntil(() => promptResponse(receipt), 15000, 'deferred prompt finished');
    verifySingleReceipt(result, deferredText);
    if (promptReceipts(blockerText).length !== 1) {
      throw new Error(`blocker was delivered ${promptReceipts(blockerText).length} times`);
    }
    await shot(page, '108-stash-expired-still-ran');
    result.evidence.push('shots/108-stash-expired-still-ran.png');
  } finally {
    await releaseControl(blocker);
    await releaseControl(deferredMarker);
    if (isRunning(cliChild)) await stopCli(cliChild);
  }
});

// ── Report ───────────────────────────────────────────────────────────────────
const finishedAt = Date.now();
const pass = scenarioResults.length > 0 && scenarioResults.every((result) => result.pass);
const report = {
  pass,
  runId,
  commit: gitCommit,
  startedAt: iso(runStartedAt),
  finishedAt: iso(finishedAt),
  durationMs: finishedAt - runStartedAt,
  webOrigin,
  machineName,
  scenarios: scenarioResults,
  limits: [
    'This fixture uses HTTP/1.1 and splits browser connections across run-owned loopback ports. The nginx template specifies HTTP/1.1 for the upstream hop. The browser-facing protocol at the public entry was not measured.',
    'The fake agent observes its own stdin, ACP replies and notifications. The legacy fixture builds archived 5439d263 source with existing dependencies, so it tests that revision rather than the exact packages installed on the two machines.',
    'New handoff and recovery semantics require the updated CLI bundled with Lody OSS on both the Mac mini and the Mac Pro. This check installs nothing on either machine.',
    'The public entry, iPhone Safari, real Claude and Codex adapters, and a crash at an ambiguous in-flight pipe write are outside these controlled cases.',
    'A turn whose prompt was written and whose executor died before the agent receipt (promptDelivery unconfirmed) has no resend button. The user retypes the message. This round does not change that.',
    'The first start of the new executor dispatches again the turn an old executor was still running. That turn is delivered twice. This round does not change that.',
    ...(legacyInitRestartCopies == null ? [] : [
      `Old executor plus current web, resend ACK, kill during agent initialize, then restart: the fake agent recorded ${legacyInitRestartCopies} copies. The old executor has no prompt journal.`,
    ]),
  ],
};
await fsp.writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
for (const result of scenarioResults) {
  console.log(`[delivery] ${result.name}: ${result.pass ? 'PASS' : 'FAIL'}`);
  if (!result.pass) console.log(`[delivery] ${result.name} error: ${result.error}`);
}
console.log(`[delivery] overall: ${pass ? 'PASS' : 'FAIL'}`);
exitCode = pass ? 0 : 1;
} catch (error) {
  console.error(error);
  await fsp.writeFile(reportPath, JSON.stringify({
    pass: false, runId, commit: gitCommit, setupError: String(error?.stack ?? error), scenarios: scenarioResults,
  }, null, 2) + '\n');
} finally {
  // Close only fixture resources, including on setup failure.
  try { await browser?.close(); } catch {}
  for (const { child } of children.reverse()) {
    if (isRunning(child)) await stopCli(child).catch((error) => console.error(error.message));
  }
  for (const sockets of socketsByPort.values()) for (const socket of sockets) socket.destroy();
  await Promise.all(webServers.map((server) => new Promise((resolve) => server.close(resolve))));
  await Promise.all([proxyLog, cliLog, loroLog, consoleLog].filter(Boolean).map((log) =>
    new Promise((resolve) => log.end(resolve))));
  for (const [label, destination] of [['current', 'cli-file-logs'], ['legacy', 'legacy-cli-file-logs']]) {
    const source = path.join(dirs.runtime, label, 'data', 'logs');
    if (fs.existsSync(source)) await fsp.cp(source, logFile(destination), { recursive: true });
  }
  await fsp.rm(path.join(dirs.runtime, 'legacy-source'), { recursive: true, force: true });
  clearTimeout(hardStop);
  console.log('Cleanup OK');
}
process.exit(exitCode);
