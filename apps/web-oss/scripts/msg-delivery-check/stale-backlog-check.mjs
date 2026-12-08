#!/usr/bin/env node
// Stale-backlog acceptance for the phone Web OSS build: after an execution-end
// restart or upgrade, a user message that sat unexecuted for more than 30
// minutes must NOT be silently executed. It must be marked not-delivered in
// the session record (a chat_failed system notice with the existing
// message_delivery_failed reason) and stay resendable, while a short restart
// must not lose messages and a live message must ignore the phone's clock.
//
//   node apps/web-oss/scripts/msg-delivery-check/stale-backlog-check.mjs DIST PROOF_DIR
//
// Scenarios (verdict.json in PROOF_DIR, exit code is the verdict):
//   stale-backlog-not-run     target: a 45-minute-old message sent while the
//                             execution end is down is NOT executed on
//                             restart; marked not-delivered exactly once; the
//                             clean page shows the marker + Resend.
//   stale-backlog-resend-runs target: tapping that Resend runs the message
//                             exactly once, no duplicate row.
//   fresh-after-restart-runs  guard: a fresh message sent while the end is
//                             down still executes after a short restart.
//   late-clock-live-runs      guard: a live message sent with the phone clock
//                             3h slow still executes.
//   delivery-suite            guard: the original msg-delivery-check.mjs,
//                             unchanged, all its scenarios pass.
//
// Evidence priority (per the task): the fake agent's JSONL receipt log is the
// primary receiver-side proof; an independent reader re-reads the session doc
// from the local server for the session record. The execution-end log is used
// only for the startup-ready line. Screenshots and UI text are supporting
// evidence. The whole run is capped well below the executor's 45-minute cap.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TOTAL_TIMEOUT_MS = 38 * 60 * 1000;
const runStartedAt = Date.now();
const runId = `w${Date.now().toString(36)}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const iso = (ms) => new Date(ms).toISOString();
const secondsRounded = (ms) => (Number.isFinite(ms) ? Math.max(0, Math.round(ms / 1000)) : 'n/a');

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(scriptDir, '..', '..', '..', '..');
const gitCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const originalCheckPath = path.resolve(scriptDir, '..', 'msg-delivery-check.mjs');
const fakeAgentPath = path.resolve(scriptDir, '..', 'msg-delivery-fake-agent.mjs');
const leaseShimPath = path.resolve(scriptDir, '..', 'msg-delivery-lease-port.mjs');
const faultShimPath = path.resolve(scriptDir, '..', 'msg-delivery-cli-faults.mjs');
const cliEntry = path.join(root, 'apps', 'cli', 'dist-dev', 'index.js');
const loroBin = path.join(root, 'packages', 'loro-streams-rpc', 'node_modules', '.bin', 'loro');

const [distArg, proofArg] = process.argv.slice(2);
if (!distArg || !proofArg) {
  console.error('Usage: node apps/web-oss/scripts/msg-delivery-check/stale-backlog-check.mjs DIST PROOF_DIR');
  process.exit(2);
}
const dist = path.resolve(distArg);
const proof = path.resolve(proofArg);
const verdictPath = path.join(proof, 'verdict.json');
await fsp.mkdir(proof, { recursive: true });

const failFast = async (message) => {
  console.error(`SETUP FAIL: ${message}`);
  throw new Error(message);
};

{
  const distReady = await fsp.stat(path.join(dist, 'index.html')).then((entry) => entry.isFile(), () => false);
  if (!distReady) await failFast(`missing built web dist at ${dist}`);
}
for (const required of [cliEntry, loroBin, fakeAgentPath, leaseShimPath, faultShimPath, originalCheckPath]) {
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
for (const dir of Object.values(dirs)) await fsp.rm(dir, { recursive: true, force: true });
for (const dir of Object.values(dirs)) await fsp.mkdir(dir, { recursive: true });
// A short alias into the evidence directory keeps macOS Unix socket paths
// within sun_path's limit while all CLI state remains under this run's proof.
const socketAliasRoot = fs.mkdtempSync('/tmp/lody-stale-backlog-');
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
let consoleLog;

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
};
const webOrigin = `http://127.0.0.1:${ports.web}`;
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
  workspace: { id: 'lw_local', slug: 'local', name: 'WF Stale Backlog' },
  user: { id: 'local:owner', name: 'WF Owner' },
  ntfy: { baseUrl: 'https://127.0.0.1:1', topic: 'wf-stale-backlog' },
  downloads: {
    pageUrl: 'https://127.0.0.1/1/',
    macArm64Url: 'https://127.0.0.1/1/LodyOSS.dmg',
    windowsX64Url: 'https://127.0.0.1/1/LodyOSS.exe',
  },
  releaseManifestUrl: 'https://127.0.0.1/1/release.json',
});
const socketsByPort = new Map();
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

const handleStreams = (req, res, corsHeaders, pathname) => {
  const localPort = req.socket.localPort;
  const startedAtMs = Date.now();
  proxyEvent('ds_request', { method: req.method, path: pathname, port: localPort });
  res.once('finish', () => proxyEvent('ds_done', { method: req.method, path: pathname, port: localPort, status: res.statusCode, durationMs: Date.now() - startedAtMs }));
  res.once('close', () => {
    if (!res.writableFinished) proxyEvent('ds_aborted', { method: req.method, path: pathname, port: localPort, durationMs: Date.now() - startedAtMs });
  });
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
    }
    if (localPort === ports.cli && pathname.includes(':rpc:res:') && req.method === 'POST') {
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
const children = [];
const scenarioResults = [];
let activeScenario;
let browser;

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

const spawnTracked = (name, command, args, options) => {
  const child = spawn(command, args, options);
  children.push({ name, child });
  return child;
};

let exitCode = 1;
// Set while the harness is up: keeps the execution end alive between
// scenarios even when a scenario fails on its own error path.
let ensureCliRunning = null;

const writeVerdictAndExit = async () => {
  const scenarios = {};
  for (const name of ['stale-backlog-not-run', 'stale-backlog-resend-runs', 'fresh-after-restart-runs', 'late-clock-live-runs', 'delivery-suite']) {
    const found = scenarioResults.find((result) => result.name === name);
    scenarios[name] = found
      ? { pass: found.pass, why: found.why }
      : { pass: false, why: '场景没有跑成：脚本在它之前中断（见 logs/setup-error.txt 或运行日志）' };
  }
  const pass = Object.values(scenarios).every((entry) => entry.pass);
  await fsp.mkdir(proof, { recursive: true });
  await fsp.writeFile(verdictPath, JSON.stringify({
    pass,
    runId,
    commit: gitCommit,
    startedAt: iso(runStartedAt),
    finishedAt: iso(Date.now()),
    scenarios,
  }, null, 2) + '\n');
  // Full per-scenario detail (entry snapshots, timings, UI texts) for the
  // reviewer; verdict.json stays the small judgement file.
  await fsp.writeFile(path.join(proof, 'stale-backlog-details.json'), JSON.stringify({
    runId,
    commit: gitCommit,
    scenarios: scenarioResults,
  }, null, 2) + '\n').catch(() => {});
  for (const [name, entry] of Object.entries(scenarios)) {
    console.log(`[stale-backlog] ${name}: ${entry.pass ? 'PASS' : 'FAIL'} — ${entry.why}`);
  }
  console.log(`[stale-backlog] overall: ${pass ? 'PASS' : 'FAIL'}`);
  exitCode = pass ? 0 : 1;
};

const hardStop = setTimeout(() => {
  const error = 'Stale-backlog check exceeded its deadline';
  console.error(error);
  fs.writeFileSync(logFile('hard-stop.txt'), `${iso(Date.now())} ${error}\n`);
  void (async () => {
    try { await writeVerdictAndExit(); } catch {}
    try { await browser?.close(); } catch {}
    for (const { child } of children) if (isRunning(child)) child.kill('SIGKILL');
    setTimeout(() => process.exit(exitCode || 1), 1000).unref();
  })();
}, Math.max(1, TOTAL_TIMEOUT_MS - (Date.now() - runStartedAt)));

const shot = async (page, name) => {
  try {
    await page.screenshot({ path: path.join(dirs.shots, `${name}.png`), timeout: 15000 });
    console.log(`[shot] ${name}.png`);
  } catch (error) {
    console.log(`[shot-fail] ${name}: ${error.message}`);
  }
};

const dumpDiagnostics = async (name, page) => {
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
        }))
    );
    dump.localStorage = await page.evaluate(() => ({
      sendFailures: localStorage.getItem('lody-session-send-failures'),
    }));
  } catch (error) {
    dump.error = String(error);
  }
  await fsp.writeFile(path.join(dirs.logs, `failure-${name}.json`), JSON.stringify(dump, null, 2));
  await shot(page, `failure-${name}`);
  console.log(`[diag] dumped failure-${name}.json + shot`);
};

const scenario = async (name, body) => {
  const result = { name, pass: false, why: '', details: {}, evidence: [] };
  activeScenario = result;
  const startedAt = Date.now();
  let diagPage = null;
  try {
    await body(result, (page) => { diagPage = page; });
  } catch (error) {
    result.error = String(error?.stack ?? error);
    console.log(`[scenario:${name}] ERROR ${result.error}`);
    if (diagPage) await dumpDiagnostics(name, diagPage).catch(() => {});
    if (!result.why) {
      result.why = `场景异常中断（没有跑完判定步骤）：${String(error?.message ?? error).slice(0, 200)}`;
    }
  } finally {
    gates.swallowRpcResponses = false;
    gates.holdSessionDocReads = false;
    gates.holdPhoneMetaWrites = false;
    releaseHeldStreams();
    if (ensureCliRunning) await ensureCliRunning().catch((error) => {
      console.log(`[scenario:${name}] CLI restart after failure failed: ${error}`);
    });
  }
  result.durationMs = Date.now() - startedAt;
  scenarioResults.push(result);
  activeScenario = undefined;
  console.log(`[scenario:${name}] ${result.pass ? 'PASS' : 'FAIL'} (${result.durationMs}ms)`);
};

try {
  // Inner harness try: a failure while building the fixture must not skip the
  // delivery-suite scenario below.
  try {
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

  // ── Streams server ─────────────────────────────────────────────────────────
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

  // ── Execution end (apps/cli) ────────────────────────────────────────────────
  const machineName = 'WF stale backlog check';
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
  const cliReadyEvents = [];
  let cliChild = null;
  const startCli = async (target = currentCli, extraEnv = {}) => {
    const child = spawnTracked(target.label, process.execPath, [
      '--import', leaseShimPath, '--import', faultShimPath, target.entry, 'start', '--machine-name', target.machineName,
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
    let readyLine = null;
    child.stdout.on('data', (chunk) => {
      cliLog.write(chunk);
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (line.includes('workspace=lw_local')) note('workspace=lw_local');
        if (line.includes(`Self-hosted agent service is ready at ${cliOrigin}`)) {
          note(`ready@${cliOrigin}`);
          readyLine = line.trim();
        }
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
    const readyAt = Date.now();
    // Startup-ready evidence: the ready line the startup code prints, plus the
    // workspace and loopback checks, recorded per start.
    const readyEvent = { pid: child.pid, readyAt: iso(readyAt), readyLine, workspace: 'lw_local', origin: cliOrigin, loopback: cliOrigin.startsWith('http://127.0.0.1:') };
    cliReadyEvents.push(readyEvent);
    await fsp.writeFile(logFile('cli-ready.json'), JSON.stringify(cliReadyEvents, null, 2) + '\n');
    console.log(`[cli] ready pid=${child.pid} at=${iso(readyAt)}`);
    return child;
  };
  cliChild = await startCli();
  ensureCliRunning = async () => {
    if (!isRunning(cliChild)) cliChild = await startCli();
  };

  const runCli = (args, { timeoutMs = 60000 } = {}) =>
    new Promise((resolve, reject) => {
      const child = spawnTracked('current-command', process.execPath, ['--import', leaseShimPath, cliEntry, ...args], {
        env: cliEnv(currentCli), cwd: currentCli.home, stdio: ['ignore', 'pipe', 'pipe'],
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
  const registerAgent = async (agentName, channel) => {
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
  };
  await registerAgent(agentNameRequest, 'request');

  const seedSession = async (label) => {
    const output = await runCli([
      'session', 'create', '--machine', machineName,
      '--agent-config', agentNameRequest,
      '--title', `wf stale ${label} ${runId}`,
      '--prompt', `WF seed ${label} ${runId}`,
      '--wait', '--timeout', '90', '--json',
    ], { timeoutMs: 120000 });
    const parsed = parseJsonLine(output.stdout);
    if (!parsed?.ok || !parsed.sessionId) await failFast(`session create failed for ${label}: ${output.stdout}\n${output.stderr}`);
    console.log(`[session] ${label} ${parsed.sessionId}`);
    return parsed.sessionId;
  };
  const staleSessionId = await seedSession('stale');
  const freshSessionId = await seedSession('fresh');
  const lateSessionId = await seedSession('late');

  // ── Receipt log helpers (primary evidence) ──────────────────────────────────
  const readAgentRecords = (channel) => {
    try {
      return fs.readFileSync(path.join(dirs.agent, `${channel}.jsonl`), 'utf8').split('\n').filter(Boolean).map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      }).filter(Boolean);
    } catch { return []; }
  };
  const agentRecordsMatching = (channel, predicate) => readAgentRecords(channel).filter(predicate);
  const countPromptRecords = (text) =>
    agentRecordsMatching('request', (record) => record.event === 'session/prompt' && record.text === text).length;
  const firstPromptRecordAt = (text) => {
    const record = agentRecordsMatching('request', (item) => item.event === 'session/prompt' && item.text === text)[0];
    return record ? Date.parse(record.ts) : null;
  };
  const waitAgentRecord = async (channel, predicate, timeoutMs, label) => {
    const startedAt = Date.now();
    for (;;) {
      const records = agentRecordsMatching(channel, predicate);
      if (records.length > 0) return { records, waitedMs: Date.now() - startedAt };
      if (Date.now() - startedAt > timeoutMs) throw new Error(`agent receipt timeout: ${label}`);
      await sleep(50);
    }
  };

  // ── Independent reader: re-read the session record from the local server ──
  const requireFromComponents = createRequire(path.join(root, 'packages', 'components', 'package.json'));
  const [{ LoroRepo }, { StreamsTransportAdapter }, { streamsSnapshotCodec }] = await Promise.all([
    import(pathToFileURL(requireFromComponents.resolve('loro-repo').replace(/\.cjs$/, '.js')).href),
    import(pathToFileURL(requireFromComponents.resolve('loro-repo/transport/streams').replace(/\.cjs$/, '.js')).href),
    import('../../../../packages/shared/src/streams-snapshot-codec.ts'),
  ]);
  const readerRepo = await LoroRepo.create({});
  await readerRepo.addTransport('streams', new StreamsTransportAdapter({
    baseUrl: cliOrigin,
    bucketId: 'lody',
    metaStreamId: 'lw_local:meta',
    docStreamId: (id) => id.startsWith('session-') ? `lw_local:s:${id.slice('session-'.length)}` : id,
    auth: () => undefined,
    snapshotCodec: streamsSnapshotCodec,
    persistence: { mode: 'ephemeral' },
  }));
  const readSessionRecord = async (sessionId) => {
    const docId = `session-${sessionId}`;
    const sync = await readerRepo.sync({ scope: 'doc', docIds: [docId] });
    if (!sync.ok) throw new Error(`reader sync failed for ${sessionId}`);
    const lease = await readerRepo.acquireDoc(docId);
    try {
      const history = lease.doc.getList('history').toJSON();
      const record = await readerRepo.getDocMeta(docId);
      return {
        history,
        meta: record && !record.deleted ? record.meta ?? null : null,
      };
    } finally {
      await lease.release();
    }
  };
  const waitForStoredTurn = async (sessionId, turnId) => {
    const startedAt = Date.now();
    for (;;) {
      let entry = null;
      try {
        const { history } = await readSessionRecord(sessionId);
        entry = history.find((item) => item.id === turnId) ?? null;
      } catch {}
      if (entry) return { entry, waitedMs: Date.now() - startedAt };
      if (Date.now() - startedAt > 30000) throw new Error(`independent reader never saw stored turn ${turnId}`);
      await sleep(300);
    }
  };
  // The not-delivered marker for a user turn: a chat_failed system notice with
  // the existing message_delivery_failed reason, positioned after that turn.
  const markerStateOf = async (sessionId, turnId) => {
    try {
      const { history } = await readSessionRecord(sessionId);
      const turnIndex = history.findIndex((item) => item.id === turnId);
      const notices = [];
      let afterTurnCount = 0;
      history.forEach((item, index) => {
        if (item.role !== 'system') return;
        for (const content of item.items ?? []) {
          if (content?.type === 'system_notice' && content?.name === 'chat_failed' && content?.meta?.reason === 'message_delivery_failed') {
            notices.push({ id: item.id, timestamp: item.timestamp, index, meta: content.meta });
            if (turnIndex >= 0 && index > turnIndex) afterTurnCount += 1;
          }
        }
      });
      return { notices, afterTurnCount, turnIndex };
    } catch {
      return { notices: [], afterTurnCount: 0, turnIndex: -1, readError: true };
    }
  };
  const userTurnsContaining = async (sessionId, text) => {
    const { history } = await readSessionRecord(sessionId);
    return history.filter((item) =>
      item.role === 'user' &&
      ((item.items ?? []).some((content) => typeof content?.text === 'string' && content.text.includes(text)) ||
        (typeof item.inputConfig?.prompt === 'string' && item.inputConfig.prompt.includes(text))));
  };

  // ── Browser ─────────────────────────────────────────────────────────────────
  const { chromium } = requireFromComponents('@playwright/test');
  consoleLog = fs.createWriteStream(logFile('browser-console.log'), { flags: 'a' });
  browser = await chromium.launch({
    headless: true,
    // The development sandbox cannot spawn normal Chromium processes; the flow
    // executor runs the same script without this flag.
    ...(process.env.LODY_MSG_DELIVERY_SINGLE_PROCESS === '1' ? { args: ['--single-process'] } : {}),
  });
  let browserOffline = false;
  // The app holds several long-lived SSE reads at once; Chromium allows six
  // HTTP/1.1 connections per origin, so without help the machine-RPC response
  // read queues behind them forever. Spread the reads across loopback origins
  // by stream name — the rewrite is invisible to the page and SSE pushes flow
  // through it — and route writes through Playwright's own fetch so they never
  // wait on a browser socket at all.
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
  const closePage = async (page) => {
    if (!page) return;
    const context = page.context();
    try { await context.close(); } catch {}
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
      const row = matches.find((item) => (item.getAttribute('data-session-turn-id') ?? '').includes('-')) ?? matches[0];
      if (!row) return null;
      return row.getAttribute('data-session-turn-id');
    }, text);
  const requireTurnId = async (page, text) => {
    let turnId;
    const startedAt = Date.now();
    for (;;) {
      turnId = await findTurnId(page, text);
      if (turnId?.includes('-')) return turnId;
      if (Date.now() - startedAt > 20000) throw new Error(`no durable user bubble for ${text} (got ${JSON.stringify(turnId)})`);
      await sleep(300);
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
  const turnGroup = (page, turnId) => page.locator('div[class*="group/usermsg"]').filter({
    has: page.locator(`[data-session-turn-id="${turnId}"][data-session-turn-role="user"]`),
  });
  const failureStatus = (group) => group.getByRole('status').filter({ hasText: '没发出去' });
  const retryButton = (group) => group.getByRole('button', { name: /^(重发|Retry)$/ });
  const waitDeliveredByText = async (page, text, timeoutMs) =>
    waitUntil(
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

  // Phone-clock control: the page's own clock, never the machine's. The clock
  // is installed before navigation and keeps running at real speed from the
  // backdated moment, so the page is simply "slow" — the message timestamp
  // (written by the phone with new Date()) comes out genuinely backdated while
  // timers, reconnects and presence logic keep working.
  const backdatePageClock = (page, ms) => page.clock.install({ time: Date.now() - ms });

  // ── 1) stale-backlog-not-run + 2) stale-backlog-resend-runs ────────────────
  const staleText = `WFSTALE ${runId}`;
  const waitForFault = async (event, marker) => {
    const { records } = await waitAgentRecord('request', (record) =>
      record.event === event && record.marker === marker, 25000, event
    );
    return records[0];
  };
  let staleTurnId = null;
  let cleanPage = null;
  await scenario('stale-backlog-not-run', async (result, onPage) => {
    // Construction (the incident's shape, see the doc page for why the
    // prescribed "send while stopped" variant cannot produce it): the phone
    // sends with its page clock set 45 minutes back while the execution end is
    // still running — the turn lands as a normal pending entry plus the
    // meta.latestUserMsgId pointer — the fixture holds the agent's initialize
    // so the prompt is never delivered, and the execution end is SIGKILLed
    // mid-flight. The fake-clock page is then closed (no page keeps fake
    // time) and the execution end starts: at its FIRST check of this session
    // the message is already lying there, pending, at least 31 minutes old.
    // Restart the execution end first: the seeding turns leave a warm agent
    // process, and a follow-up prompt reuses it without a fresh initialize,
    // which the initialize-fault hold below needs in order to bite.
    await stopCli(cliChild);
    cliChild = await startCli();
    const holdMarker = `${runId}-stale-hold`;
    const initFaultPath = path.join(dirs.control, 'initialize-fault');
    let sendPage = null;
    let stored = null;
    try {
      await fsp.writeFile(initFaultPath, JSON.stringify({ kind: 'hold', marker: holdMarker }));
      sendPage = await newPhonePage();
      onPage(sendPage);
      await backdatePageClock(sendPage, 45 * 60 * 1000);
      await openSession(sendPage, staleSessionId);
      await sendMessage(sendPage, staleText);
      staleTurnId = await requireTurnId(sendPage, staleText);
      result.details.turnId = staleTurnId;
      const blocked = await waitForFault('initialize_blocked', holdMarker);
      result.details.initializeBlockedAt = blocked.ts;
      stored = await waitForStoredTurn(staleSessionId, staleTurnId);
      result.details.storedEntry = {
        id: stored.entry.id,
        timestamp: stored.entry.timestamp,
        status: stored.entry.status ?? null,
        read: stored.entry.read ?? null,
        dispatchDeferred: stored.entry.dispatchDeferred ?? null,
        promptDelivery: stored.entry.promptDelivery ?? null,
      };
      const { meta } = await readSessionRecord(staleSessionId);
      result.details.metaPointer = {
        latestUserMsgId: meta?.latestUserMsgId ?? null,
        lastHandledUserMsgId: meta?.lastHandledUserMsgId ?? null,
      };
      result.details.clockOffsetMin = 45;
      const copiesBeforeKill = countPromptRecords(staleText);
      result.details.copiesBeforeKill = copiesBeforeKill;
      if (copiesBeforeKill !== 0) throw new Error(`the held agent already received the prompt (${copiesBeforeKill} copies)`);
      await shot(sendPage, 'stale-1-sent-then-killed');
      await stopCli(cliChild, 'SIGKILL');
    } finally {
      await fsp.rm(initFaultPath, { force: true }).catch(() => {});
      await fsp.writeFile(path.join(dirs.control, `release-${holdMarker}`), 'release\n').catch(() => {});
    }
    await closePage(sendPage);
    cliChild = await startCli();
    const readyEvent = cliReadyEvents.at(-1);
    const readyAt = Date.parse(readyEvent.readyAt);
    result.details.cliReady = readyEvent;
    const ageAtReadyMin = (readyAt - Date.parse(stored.entry.timestamp)) / 60000;
    result.details.ageAtReadyMin = Number(ageAtReadyMin.toFixed(2));

    // Judge from the receiving side only: the marker (chat_failed notice with
    // message_delivery_failed) in the server-side session record, and the fake
    // agent's receipts. Poll for up to 3 minutes after ready.
    const markerDeadline = Date.now() + 180000;
    let markerSeenAt = null;
    let poll = { afterTurnCount: 0, notices: [] };
    while (Date.now() < markerDeadline) {
      poll = await markerStateOf(staleSessionId, staleTurnId);
      if (poll.afterTurnCount > 0) { markerSeenAt = Date.now(); break; }
      await sleep(1000);
    }
    result.details.markerAfterReadyMs = markerSeenAt ? markerSeenAt - readyAt : null;
    result.details.markerNotices = poll.notices;
    const copiesAtMarker = countPromptRecords(staleText);
    result.details.copiesWhenMarkerSeen = copiesAtMarker;
    await sleep(20000);
    const copiesAfter20s = countPromptRecords(staleText);
    result.details.copiesAfter20s = copiesAfter20s;
    const firstCopyAt = firstPromptRecordAt(staleText);
    result.details.firstCopyAfterReadyMs = firstCopyAt == null ? null : firstCopyAt - readyAt;

    // Second restart: the marker must stay exactly one and the message must
    // still not execute.
    await stopCli(cliChild);
    cliChild = await startCli();
    const secondReadyAt = Date.parse(cliReadyEvents.at(-1).readyAt);
    await sleep(60000);
    const poll2 = await markerStateOf(staleSessionId, staleTurnId);
    const copiesAfterRestart = countPromptRecords(staleText);
    result.details.afterSecondRestart = {
      markerCount: poll2.afterTurnCount,
      copies: copiesAfterRestart,
      waitedMs: Date.now() - secondReadyAt,
    };

    // Clean page: a fresh browser context (new storage) sees only what is in
    // the session record — the not-delivered marker on this message plus a
    // Resend control. The reason text is recorded verbatim for the reviewer.
    cleanPage = await newPhonePage();
    onPage(cleanPage);
    await openSession(cleanPage, staleSessionId);
    const group = turnGroup(cleanPage, staleTurnId);
    let failureText = null;
    try {
      await failureStatus(group).waitFor({ state: 'visible', timeout: 25000 });
      failureText = (await failureStatus(group).innerText()).trim();
    } catch { failureText = null; }
    let undeliveredLabel = null;
    if (!failureText) {
      try {
        const label = group.getByText(/未送达|没送达|Not delivered/i).first();
        await label.waitFor({ state: 'visible', timeout: 8000 });
        undeliveredLabel = (await label.innerText()).trim();
      } catch { undeliveredLabel = null; }
    }
    let noticeText = null;
    if (!failureText && !undeliveredLabel) {
      try {
        const notice = cleanPage.getByText(/消息送达失败|Message delivery failed/i).first();
        await notice.waitFor({ state: 'visible', timeout: 8000 });
        noticeText = (await notice.innerText()).trim();
      } catch { noticeText = null; }
    }
    let retryVisible = false;
    try {
      await retryButton(group).waitFor({ state: 'visible', timeout: 20000 });
      retryVisible = true;
    } catch { retryVisible = false; }
    const groupText = await group.innerText().catch(() => null);
    result.details.cleanPage = {
      failureStatus: failureText,
      undeliveredLabel,
      noticeText,
      retryVisible,
      groupText: (groupText ?? '').slice(0, 400),
    };
    await shot(cleanPage, 'stale-1-clean-page-undelivered');
    result.evidence.push('shots/stale-1-clean-page-undelivered.png', 'agent/request.jsonl', 'logs/cli-ready.json', 'logs/proxy-events.jsonl');

    const reasonText = failureText ?? undeliveredLabel ?? noticeText ?? '(无)';
    result.pass =
      ageAtReadyMin >= 31 &&
      poll.afterTurnCount === 1 &&
      copiesAtMarker === 0 &&
      copiesAfter20s === 0 &&
      poll2.afterTurnCount === 1 &&
      copiesAfterRestart === 0 &&
      retryVisible &&
      Boolean(failureText || undeliveredLabel || noticeText);
    result.why = result.pass
      ? `执行端就绪后 ${secondsRounded(markerSeenAt - readyAt)} 秒，独立读者在会话记录里看到这条消息后面的 message_delivery_failed 系统提示（恰好 1 条）；就绪时这条已 ${ageAtReadyMin.toFixed(1)} 分钟旧（页面时钟拨回 45 分钟后发送）。假 agent 收件 0 份；标记出现后再等 20 秒仍 0 份；再停一次、再起执行端、等 60 秒，标记仍恰好 1 条、收件仍 0 份。干净页面（新存储）上这条显示「${reasonText}」且有「重发」。`
      : `起执行端时这条消息 ${ageAtReadyMin.toFixed(1)} 分钟旧。就绪后 180 秒内会话记录里 message_delivery_failed 标记 ${poll.afterTurnCount} 条（${markerSeenAt ? `就绪后 ${secondsRounded(markerSeenAt - readyAt)} 秒出现` : '没有出现'}）；假 agent 收件 ${copiesAfter20s} 份（${firstCopyAt == null ? '未执行' : `补跑了：第一份在就绪后 ${secondsRounded(firstCopyAt - readyAt)} 秒`}）；第二次重启后等 60 秒标记 ${poll2.afterTurnCount} 条、收件 ${copiesAfterRestart} 份；干净页面上「重发」按钮${retryVisible ? '可见' : '不可见'}，状态文字「${reasonText}」。`;
  });

  await scenario('stale-backlog-resend-runs', async (result, onPage) => {
    if (!staleTurnId) throw new Error('前置场景没有拿到 stale 消息的 turn id');
    if (!cleanPage) {
      cleanPage = await newPhonePage();
      await openSession(cleanPage, staleSessionId);
    }
    onPage(cleanPage);
    const copiesBefore = countPromptRecords(staleText);
    result.details.copiesBeforeTap = copiesBefore;
    if (copiesBefore > 0) {
      result.pass = false;
      result.why = `点「重发」之前假 agent 已经有 ${copiesBefore} 份收件——这条积压消息已经被自动执行过，不该再点重发。`;
      return;
    }
    const group = turnGroup(cleanPage, staleTurnId);
    const retry = retryButton(group);
    let retryVisible = true;
    try {
      await retry.waitFor({ state: 'visible', timeout: 20000 });
    } catch { retryVisible = false; }
    result.details.retryVisible = retryVisible;
    if (!retryVisible) {
      const groupText = await group.innerText().catch(() => null);
      result.details.groupText = (groupText ?? '').slice(0, 400);
      await shot(cleanPage, 'stale-2-no-retry-button');
      result.pass = false;
      result.why = `干净页面上这条消息没有「重发」按钮可点。气泡周边文字：「${(groupText ?? '').slice(0, 200)}」。`;
      return;
    }
    await shot(cleanPage, 'stale-2-before-tap');
    await retry.tap({ timeout: 10000 });
    const tappedAt = Date.now();
    result.details.tappedAt = iso(tappedAt);
    let copiesAt30s = 0;
    const tapDeadline = Date.now() + 30000;
    while (Date.now() < tapDeadline) {
      copiesAt30s = countPromptRecords(staleText);
      if (copiesAt30s >= 1) break;
      await sleep(500);
    }
    await sleep(20000);
    const copiesAfter20s = countPromptRecords(staleText);
    result.details.copiesWithin30s = copiesAt30s;
    result.details.copiesAfterPlus20s = copiesAfter20s;
    let delivered = false;
    try {
      await waitDeliveredByText(cleanPage, staleText, 30000);
      delivered = true;
    } catch { delivered = false; }
    result.details.deliveredCheckVisible = delivered;
    const bubbles = await cleanPage.getByText(staleText, { exact: true }).count();
    result.details.bubbleCount = bubbles;
    const serverUserTurns = await userTurnsContaining(staleSessionId, staleText);
    result.details.serverUserTurnCount = serverUserTurns.length;
    result.details.serverUserTurnIds = serverUserTurns.map((entry) => entry.id);
    await shot(cleanPage, 'stale-2-after-resend');
    result.evidence.push('shots/stale-2-before-tap.png', 'shots/stale-2-after-resend.png', 'agent/request.jsonl', 'logs/proxy-events.jsonl');
    const firstCopyAt = firstPromptRecordAt(staleText);
    result.pass =
      copiesAt30s === 1 &&
      copiesAfter20s === 1 &&
      delivered &&
      bubbles === 1 &&
      serverUserTurns.length === 1;
    result.why = result.pass
      ? `点「重发」后 ${firstCopyAt == null ? '?' : secondsRounded(firstCopyAt - tappedAt)} 秒假 agent 恰好收到 1 份；再等 20 秒仍恰好 1 份；这条消息变成已送达（对勾）；气泡只有 ${bubbles} 个；独立读者读到会话记录里这条用户消息仍只有 ${serverUserTurns.length} 条（没有多出第二条）。`
      : `点「重发」后 30 秒内假 agent 收到 ${copiesAt30s} 份；+20 秒后 ${copiesAfter20s} 份；已送达对勾${delivered ? '出现' : '未出现'}；气泡 ${bubbles} 个；会话记录里这条用户消息 ${serverUserTurns.length} 条。`;
  });

  await closePage(cleanPage).catch(() => {});
  cleanPage = null;

  // ── 3) fresh-after-restart-runs ────────────────────────────────────────────
  const freshText = `WFFRESH ${runId}`;
  await scenario('fresh-after-restart-runs', async (result, onPage) => {
    // Restart the execution end first: the seeding turns (and, on the
    // unfixed build, scenario 1's auto-run) leave a warm agent process, and a
    // follow-up prompt reuses it without a fresh initialize, which the
    // initialize-fault hold below needs in order to bite.
    await stopCli(cliChild);
    cliChild = await startCli();
    // Same construction as scenario 1 but with a real-time page clock: a fresh
    // pending message whose dispatch was interrupted mid-initialize; the
    // restart must still run it. Stop-to-ready stays under two minutes.
    const holdMarker = `${runId}-fresh-hold`;
    const initFaultPath = path.join(dirs.control, 'initialize-fault');
    let freshPage = null;
    let stoppedAt = Date.now();
    try {
      await fsp.writeFile(initFaultPath, JSON.stringify({ kind: 'hold', marker: holdMarker }));
      freshPage = await newPhonePage();
      onPage(freshPage);
      await openSession(freshPage, freshSessionId);
      await sendMessage(freshPage, freshText);
      const turnId = await requireTurnId(freshPage, freshText);
      result.details.turnId = turnId;
      const blocked = await waitForFault('initialize_blocked', holdMarker);
      result.details.initializeBlockedAt = blocked.ts;
      const stored = await waitForStoredTurn(freshSessionId, turnId);
      result.details.storedEntry = {
        timestamp: stored.entry.timestamp,
        status: stored.entry.status ?? null,
        read: stored.entry.read ?? null,
        dispatchDeferred: stored.entry.dispatchDeferred ?? null,
      };
      const copiesBeforeKill = countPromptRecords(freshText);
      result.details.copiesBeforeKill = copiesBeforeKill;
      stoppedAt = Date.now();
      await stopCli(cliChild, 'SIGKILL');
    } finally {
      await fsp.rm(initFaultPath, { force: true }).catch(() => {});
      await fsp.writeFile(path.join(dirs.control, `release-${holdMarker}`), 'release\n').catch(() => {});
    }
    await closePage(freshPage);
    cliChild = await startCli();
    const readyAt = Date.parse(cliReadyEvents.at(-1).readyAt);
    result.details.stopToReadyMs = readyAt - stoppedAt;
    let copies = 0;
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      copies = countPromptRecords(freshText);
      if (copies >= 1) break;
      await sleep(500);
    }
    const firstCopyAt = firstPromptRecordAt(freshText);
    result.details.copiesWithin60s = copies;
    result.details.firstCopyAfterReadyMs = firstCopyAt == null ? null : firstCopyAt - readyAt;
    await sleep(20000);
    const copiesAfter20s = countPromptRecords(freshText);
    result.details.copiesAfterPlus20s = copiesAfter20s;
    result.pass = result.details.stopToReadyMs <= 120000 && copies === 1 && copiesAfter20s === 1;
    result.why = result.pass
      ? `停执行端到就绪 ${secondsRounded(result.details.stopToReadyMs)} 秒（<2 分钟）；就绪后 ${result.details.firstCopyAfterReadyMs == null ? '?' : secondsRounded(result.details.firstCopyAfterReadyMs)} 秒假 agent 恰好收到 1 份（这条是新消息）；再等 20 秒仍恰好 1 份。`
      : `停到就绪 ${secondsRounded(result.details.stopToReadyMs)} 秒；就绪后 60 秒内假 agent 收到 ${copies} 份；+20 秒后 ${copiesAfter20s} 份。新消息在短暂重启后${copies === 1 && copiesAfter20s === 1 ? '照常执行' : '丢了或重复了'}。`;
  });

  // ── 4) late-clock-live-runs ────────────────────────────────────────────────
  const lateText = `WFLATE ${runId}`;
  await scenario('late-clock-live-runs', async (result, onPage) => {
    if (!isRunning(cliChild)) cliChild = await startCli();
    const latePage = await newPhonePage();
    onPage(latePage);
    await backdatePageClock(latePage, 3 * 60 * 60 * 1000);
    await openSession(latePage, lateSessionId);
    const sentAt = await sendMessage(latePage, lateText);
    const turnId = await requireTurnId(latePage, lateText);
    result.details.turnId = turnId;
    const stored = await waitForStoredTurn(lateSessionId, turnId);
    result.details.storedEntryTimestamp = stored.entry.timestamp;
    result.details.clockOffsetHours = 3;
    let copies = 0;
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      copies = countPromptRecords(lateText);
      if (copies >= 1) break;
      await sleep(500);
    }
    const firstCopyAt = firstPromptRecordAt(lateText);
    result.details.copiesWithin30s = copies;
    result.details.firstCopyAfterSendMs = firstCopyAt == null ? null : firstCopyAt - sentAt;
    await sleep(20000);
    const copiesAfter20s = countPromptRecords(lateText);
    result.details.copiesAfterPlus20s = copiesAfter20s;
    await closePage(latePage);
    result.pass = copies === 1 && copiesAfter20s === 1;
    result.why = result.pass
      ? `执行端一直在跑；页面时钟拨慢 3 小时后发送（消息时间戳 ${stored.entry.timestamp}）；发出后 ${result.details.firstCopyAfterSendMs == null ? '?' : secondsRounded(result.details.firstCopyAfterSendMs)} 秒假 agent 恰好收到 1 份；再等 20 秒仍恰好 1 份。运行中新到的消息不看手机时钟。`
      : `页面时钟拨慢 3 小时后发送；发出后 30 秒内假 agent 收到 ${copies} 份；+20 秒后 ${copiesAfter20s} 份。运行中的新消息被手机时钟误伤了。`;
  });

  // Tear this harness down before running the original delivery suite as an
  // independent child process.
  ensureCliRunning = null;
  try { await browser.close(); } catch {}
  browser = null;
  for (const { child } of children.reverse()) {
    if (isRunning(child)) await stopCli(child).catch((error) => console.error(error.message));
  }
  for (const sockets of socketsByPort.values()) for (const socket of sockets) socket.destroy();
  await Promise.all(webServers.map((server) => new Promise((resolve) => server.close(resolve))));
  try { await readerRepo.destroy(); } catch {}
} catch (error) {
  console.error(error);
  await fsp.writeFile(logFile('setup-error.txt'), String(error?.stack ?? error) + '\n').catch(() => {});
}

// ── 5) delivery-suite: the original msg-delivery-check.mjs, unchanged ────────
await scenario('delivery-suite', async (result) => {
  const suiteProof = path.join(proof, 'delivery-suite');
  await fsp.mkdir(suiteProof, { recursive: true });
  const child = spawn(process.execPath, [originalCheckPath, dist, suiteProof], {
    env: process.env,
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logStream = fs.createWriteStream(logFile('delivery-suite.log'), { flags: 'a' });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; logStream.write(chunk); });
  child.stderr.on('data', (chunk) => { output += chunk; logStream.write(chunk); });
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(124); }, 13 * 60 * 1000);
    child.once('close', (exitCode) => { clearTimeout(timer); resolve(exitCode ?? 1); });
  });
  await new Promise((resolve) => logStream.end(resolve));
  result.details.exitCode = code;
  // The scenario list of the original script at this card's baseline
  // (e9e6764d, verified against its delivery.json): every one of them must
  // still run and pass, unchanged — none missing, none altered, none added.
  const expectedScenarios = [
    'normal-send',
    'steer-request-channel',
    'steer-prompt-channel',
    'send-fail-cli-down',
    'send-fail-phone-offline',
    'send-fail-receipt-lost',
    'resend-after-receipt-lost',
    'offline-catchup',
    'composer-draft',
    'handoff-failure-agent-start',
    'handoff-failure-prompt-write',
    'handoff-failure-cancel',
    'post-receipt-agent-failure',
    'ack-then-cli-restart',
    'ack-then-cli-sigkill-restart',
    'ack-then-cli-uncaught-restart',
    'unhanded-turn-recovered-after-restart',
    'cold-start-intermediate-state',
    'legacy-cli-compatibility',
    'historical-terminal-rows-current-cli',
    'legacy-terminal-receipt-after-reload',
    'deferred-send-release-web-and-legacy-cli',
    'deferred-send-current-cli',
    'legacy-processing-after-interruption',
    'legacy-resend-then-upgraded-cli',
    'deferred-resend-restart-during-init',
    'deferred-resend-legacy-restart-during-init',
    'deferred-resend-outlives-stash',
  ];
  let report = null;
  try {
    report = JSON.parse(await fsp.readFile(path.join(suiteProof, 'delivery.json'), 'utf8'));
  } catch { report = null; }
  if (!report) {
    result.pass = false;
    result.why = `原有 msg-delivery-check.mjs 没有写出 delivery.json（退出码 ${code}）。它的输出尾部：${output.slice(-400)}`;
    return;
  }
  const ran = report.scenarios ?? [];
  const ranNames = ran.map((entry) => entry.name);
  const missing = expectedScenarios.filter((name) => !ranNames.includes(name));
  const failed = ran.filter((entry) => !entry.pass).map((entry) => entry.name);
  const extra = ranNames.filter((name) => !expectedScenarios.includes(name));
  result.details.scenariosRan = ranNames;
  result.details.failed = failed;
  result.evidence.push('delivery-suite/delivery.json', 'logs/delivery-suite.log');
  result.pass = code === 0 && report.pass === true && missing.length === 0 && failed.length === 0 && extra.length === 0;
  result.why = result.pass
    ? `原有 msg-delivery-check.mjs 原样跑完：退出码 0，delivery.json 里 ${ran.length} 个场景全过（一条不少、断言未动）。`
    : `原有 msg-delivery-check.mjs：退出码 ${code}；跑了 ${ran.length}/${expectedScenarios.length} 个场景；缺了 [${missing.join('、')}]；没过 [${failed.join('、')}]；多出 [${extra.join('、')}]。`;
});

await writeVerdictAndExit();
} catch (outerError) {
  console.error(outerError);
  await writeVerdictAndExit().catch(() => {});
} finally {
  try { await browser?.close(); } catch {}
  for (const { child } of children.reverse()) {
    if (isRunning(child)) await stopCli(child).catch((error) => console.error(error.message));
  }
  for (const sockets of socketsByPort.values()) for (const socket of sockets) socket.destroy();
  await Promise.all(webServers.map((server) => new Promise((resolve) => server.close(resolve))));
  await Promise.all([proxyLog, cliLog, loroLog, consoleLog].filter(Boolean).map((log) =>
    new Promise((resolve) => log.end(resolve))));
  const cliLogsSource = path.join(dirs.runtime, 'current', 'data', 'logs');
  if (fs.existsSync(cliLogsSource)) await fsp.cp(cliLogsSource, logFile('cli-file-logs'), { recursive: true }).catch(() => {});
  clearTimeout(hardStop);
  console.log('Cleanup OK');
}
process.exit(exitCode);
