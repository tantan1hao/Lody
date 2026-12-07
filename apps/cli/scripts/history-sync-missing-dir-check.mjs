import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const proofArg = process.argv[2];
assert(proofArg, 'Usage: history-sync-missing-dir-check.mjs <evidence directory>');
const proof = path.resolve(proofArg);
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const cli = path.join(repo, 'apps/cli/dist-dev/index.js');
const loro = path.join(repo, 'packages/loro-streams-rpc/node_modules/.bin/loro');
const leaseShim = path.join(repo, 'apps/web-oss/scripts/msg-delivery-lease-port.mjs');
const loopback = '127.0.0.1';
const workspaceId = 'lw_local';
const machineName = 'WF history sync spawn';
const children = new Set();
const stopAt = AbortSignal.timeout(470_000);
const pause = (ms) => sleep(ms, undefined, { signal: stopAt });

const results = { cleanup_ok: false };
let runtime;
let shortPath;
let proxy;
let streamsPort;
let streamsProcess;
let origin;

function running(child) {
  return child && !child.finished && child.exitCode === null && child.signalCode === null;
}

function launch(command, args, env, logName) {
  stopAt.throwIfAborted();
  const child = spawn(command, args, { env, cwd: runtime, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  child.output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      child.output += chunk;
    });
  }
  child.on('error', (error) => {
    child.output += String(error);
  });
  child.done = new Promise((resolve) =>
    child.once('close', (code, signal) => {
      child.finished = true;
      child.result = code ?? signal;
      resolve();
    })
  );
  child.save = () => fs.writeFile(path.join(proof, logName), child.output);
  return child;
}

async function until(check, ms, message) {
  const deadline = performance.now() + ms;
  do {
    if (await check()) return;
    await pause(100);
  } while (performance.now() < deadline);
  throw new Error(message);
}

async function stop(child) {
  if (running(child)) {
    child.kill('SIGTERM');
    await Promise.race([child.done, sleep(3_000, undefined, { ref: false })]);
  }
  if (running(child)) {
    child.kill('SIGKILL');
    await Promise.race([child.done, sleep(1_000, undefined, { ref: false })]);
  }
  await child.save();
  return child.finished === true;
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, loopback, resolve);
  });
  const { port } = server.address();
  if (port !== 17789) return port;
  await new Promise((resolve) => server.close(resolve));
  return listen(server);
}

async function freePort() {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function proxyRequest(req, res) {
  if (req.url === '/.well-known/lody-oss.json') {
    res.setHeader('content-type', 'application/json');
    return res.end(
      JSON.stringify({
        version: 1,
        controlOrigin: origin,
        workspace: { id: workspaceId, slug: 'local', name: 'WF History Sync' },
        user: { id: 'local:owner', name: 'WF Owner' },
        ntfy: { baseUrl: 'https://127.0.0.1:1', topic: 'wf-history-sync' },
        downloads: {
          pageUrl: 'https://127.0.0.1:1/',
          macArm64Url: 'https://127.0.0.1:1/LodyOSS.dmg',
          windowsX64Url: 'https://127.0.0.1:1/LodyOSS.exe',
        },
        releaseManifestUrl: 'https://127.0.0.1:1/release.json',
      })
    );
  }
  if (req.url === '/session/status') return res.end('ok');
  if (!req.url.startsWith('/ds/')) {
    res.writeHead(404);
    return res.end();
  }
  const upstream = http.request(
    {
      hostname: loopback,
      port: streamsPort,
      path: req.url,
      method: req.method,
      headers: { ...req.headers, host: `${loopback}:${streamsPort}` },
    },
    (incoming) => {
      res.writeHead(incoming.statusCode, incoming.headers);
      incoming.pipe(res);
    }
  );
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  });
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}

async function startEnvironment() {
  await Promise.all([cli, loro, leaseShim].map((file) => fs.access(file)));
  await fs.mkdir(proof, { recursive: true });
  runtime = await fs.mkdtemp(path.join(await fs.realpath(proof), 'runtime-'));
  // Unix socket names must fit sun_path. All state lives under the evidence
  // directory, reached via a private short alias only for socket path length.
  shortPath = await fs.mkdtemp('/tmp/lody-hs-');
  await fs.symlink(runtime, path.join(shortPath, 'r'));
  for (let attempt = 0; attempt < 5; attempt++) {
    streamsPort = await freePort();
    streamsProcess = launch(
      loro,
      [
        'dev',
        '--db-path',
        path.join(runtime, 'streams.sqlite'),
        '--host',
        loopback,
        '--port',
        String(streamsPort),
        '--protocol',
        'http1',
      ],
      { PATH: process.env.PATH, HOME: runtime, TMPDIR: runtime },
      `streams-${attempt}.log`
    );
    try {
      await until(
        async () => {
          assert(running(streamsProcess), streamsProcess.output);
          const url = `http://${loopback}:${streamsPort}/ds/lody`;
          try {
            const bucket = await fetch(url, { method: 'PUT', signal: AbortSignal.timeout(1_000) });
            return (
              bucket.ok &&
              (
                await fetch(`${url}/wf-probe`, {
                  method: 'PUT',
                  signal: AbortSignal.timeout(1_000),
                })
              ).ok
            );
          } catch {
            return false;
          }
        },
        12_000,
        'Streams did not initialize'
      );
      break;
    } catch (error) {
      await stop(streamsProcess);
      if (!/address already in use|EADDRINUSE/i.test(streamsProcess.output) || attempt === 4)
        throw error;
    }
  }
  proxy = http.createServer(proxyRequest);
  origin = `http://${loopback}:${await listen(proxy)}`;
}

async function makeDaemon(label) {
  const directory = path.join(runtime, label);
  const home = path.join(directory, 'home');
  const tmp = path.join(directory, 'tmp');
  const data = path.join(shortPath, 'r', label, 'data');
  await Promise.all([home, tmp, data].map((dir) => fs.mkdir(dir, { recursive: true })));
  assert.equal(await fs.realpath(data), path.join(directory, 'data'));
  const socketPath = path.join(data, 'run/lody-oss-control.sock');
  assert(Buffer.byteLength(path.join(data, 'run/lody-oss-loro-data-plane.sock')) <= 103);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: tmp,
    LODY_DATA_DIR: data,
    LODY_PLATFORM: 'self-hosted',
    LODY_OSS_CONTROL_URL: origin,
    LODY_OSS_UPDATE_URL: origin,
    LODY_RUNTIME_BASE_URL: `${origin}/fake-runtime`,
    LODY_DISABLE_SHELL_ENV: '1',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
    NODE_OPTIONS: `--import=${JSON.stringify(leaseShim)}`,
  };
  let child;
  let machineId;
  let runLogName;
  let startedAt;

  function post(payload) {
    assert(machineId && running(child), 'Control requests require a verified running CLI');
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath,
          path: '/project-control',
          method: 'POST',
          agent: false,
          signal: AbortSignal.any([stopAt, AbortSignal.timeout(15_000)]),
          headers: { 'content-type': 'application/json', 'x-lody-local-control': '1' },
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (part) => {
            body += part;
          });
          res.on('error', reject);
          res.on('end', () => {
            try {
              resolve(JSON.parse(body));
            } catch (error) {
              reject(error);
            }
          });
        }
      );
      req.on('error', reject);
      req.end(JSON.stringify({ machineId, ...payload }));
    });
  }

  return {
    get child() {
      return child;
    },
    directory,
    async start(logName) {
      assert(!running(child), 'Previous CLI is still running');
      machineId = undefined;
      for (let attempt = 0; attempt < 5; attempt++) {
        env.LODY_MSG_DELIVERY_LEASE_PORT = String(await freePort());
        // The checked preload replaces both listens and connections for the
        // desktop's lease, before importing any of the actual CLI code.
        assert(Number(env.LODY_MSG_DELIVERY_LEASE_PORT) !== 17789);
        startedAt = new Date().toISOString();
        runLogName = attempt ? logName.replace('.log', `-retry-${attempt}.log`) : logName;
        child = launch(
          process.execPath,
          [cli, 'start', '--machine-name', machineName],
          env,
          runLogName
        );
        try {
          await until(
            async () => {
              assert(running(child), child.output);
              return (
                child.output.includes('workspace=lw_local') &&
                child.output.includes(`Self-hosted agent service is ready at ${origin}.`) &&
                (await fs.stat(socketPath).then(
                  (stat) => stat.isSocket(),
                  () => false
                ))
              );
            },
            45_000,
            'CLI did not prove isolated workspace, origin and control socket readiness'
          );
          assert.equal(
            await fs.realpath(socketPath),
            path.join(directory, 'data/run/lody-oss-control.sock')
          );
          machineId = (await fs.readFile(path.join(data, 'machine-id'), 'utf8')).trim();
          return;
        } catch (error) {
          await stop(child);
          if (
            !/address already in use|EADDRINUSE|already owns the local agent runtime/i.test(
              child.output
            ) ||
            attempt === 4
          )
            throw error;
        }
      }
    },
    async config(agentType, command, args = []) {
      const config = launch(
        process.execPath,
        [
          cli,
          'agent-config',
          'create',
          '--machine',
          machineId,
          '--agent-type',
          agentType,
          '--command',
          command,
          ...args.flatMap((arg) => ['--arg', arg]),
          '--json',
        ],
        env,
        `${label}-${agentType}.log`
      );
      await until(() => config.finished, 30_000, 'Agent config command timed out');
      await config.save();
      assert.equal(config.result, 0, config.output);
      assert.match(config.output, /"ok":\s*true/);
    },
    async add(name) {
      const rootPath = path.join(directory, name);
      await fs.mkdir(rootPath);
      const result = await post({ type: 'local-project/add', rootPath });
      assert.equal(result.ok, true, JSON.stringify(result));
      return { rootPath, id: result.result.localProjectId };
    },
    sync(project, provider) {
      return post({
        type: 'local-project/sync-history',
        workspaceId,
        localProjectId: project.id,
        provider:
          typeof provider === 'string' ? { cliType: 'custom', agentType: provider } : provider,
      });
    },
    get logName() {
      return runLogName;
    },
    async daemonWarnings() {
      const logDir = path.join(data, 'logs');
      const files = (await fs.readdir(logDir)).filter((file) => file.endsWith('.log'));
      const content = await Promise.all(
        files.map((file) => fs.readFile(path.join(logDir, file), 'utf8'))
      );
      const warnings = content
        .flatMap((log) => log.split('\n'))
        .filter(
          (line) =>
            line.slice(0, 24) >= startedAt &&
            line.includes('[WARN]') &&
            line.includes('History sync skipped for project')
        );
      if (warnings.length) {
        await fs.writeFile(
          path.join(proof, runLogName.replace('.log', '-warnings.log')),
          warnings.join('\n') + '\n'
        );
      }
      return warnings;
    },
    stop() {
      return stop(child);
    },
  };
}

const fakeAgent = `
import { createInterface } from 'node:readline';
for await (const line of createInterface({input: process.stdin})) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const result = method === 'initialize'
    ? { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } } }
    : method === 'session/list'
    ? { sessions: [{ sessionId: 'wf-synthetic-history', cwd: params.cwd, title: 'Synthetic history' }] }
    : null;
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
}
`;

const scenarios = [
  { name: 'missing_dir', provider: 'wf-good', reason: /project directory does not exist/i },
  {
    name: 'missing_cmd',
    provider: 'wf-missing',
    reason: /could not start history adapter.*nonexistent-acp.*ENOENT/i,
  },
];

async function observe(daemon, since) {
  do {
    assert(running(daemon.child), `CLI exited: ${daemon.child.result}`);
    const remaining = 60_000 - (performance.now() - since);
    if (remaining <= 0) break;
    await Promise.race([daemon.child.done, pause(Math.min(1_000, remaining))]);
  } while (true);
  return (performance.now() - since) / 1_000;
}

function expectFailure(response, reason, projectId) {
  assert.equal(response.ok, false, JSON.stringify(response));
  assert.match(response.message ?? '', reason);
  assert(response.message.includes(projectId), response.message);
}

function expectGoodProject(response) {
  assert.equal(response.ok, true, JSON.stringify(response));
  assert(
    response.result.sessions.some((session) => session.acpSessionId === 'wf-synthetic-history'),
    JSON.stringify(response)
  );
}

async function runScenario(fakePath, { name, provider, reason }) {
  const daemon = await makeDaemon(name);
  await daemon.start(`${name}.log`);
  await daemon.config('wf-good', process.execPath, [fakePath]);
  if (name === 'missing_cmd') {
    await daemon.config(provider, path.join(daemon.directory, 'nonexistent-acp'));
  }
  const bad = await daemon.add('bad-project');
  const good = await daemon.add('good-project');
  if (name === 'missing_dir') await fs.rmdir(bad.rootPath);
  const result = (results[name] = {
    crashed: false,
    alive_sec: 0,
    warned: false,
    other_project_synced: false,
    evidence: [],
  });
  const calls = [];
  try {
    const response = await daemon.sync(bad, provider);
    const failedAt = performance.now();
    calls.push({ projectId: bad.id, provider, response });
    result.request_ok = response.ok;
    expectFailure(response, reason, bad.id);

    const goodResponse = await daemon.sync(good, 'wf-good');
    calls.push({ projectId: good.id, provider: 'wf-good', response: goodResponse });
    expectGoodProject(goodResponse);
    result.other_project_synced = true;

    if (name === 'missing_dir') {
      const repeat = (results.repeat = { requests: 0, warn_lines: 0, crashed: false });
      try {
        for (let i = 0; i < 20; i++) {
          await pause(1_000);
          const repeated = await daemon.sync(bad, provider);
          calls.push({ projectId: bad.id, provider, response: repeated });
          expectFailure(repeated, reason, bad.id);
          repeat.requests++;
        }
        repeat.warn_lines = (await daemon.daemonWarnings()).filter(
          (line) => line.includes(bad.id) && reason.test(line)
        ).length;
        assert(repeat.warn_lines >= 1 && repeat.warn_lines <= 3, JSON.stringify(repeat));
      } finally {
        repeat.crashed = !running(daemon.child);
      }
    }

    result.alive_sec = await observe(daemon, failedAt);
    const warnings = (await daemon.daemonWarnings()).filter(
      (line) => line.includes(bad.id) && reason.test(line)
    );
    result.warned = warnings.some((line) => line.includes(bad.rootPath));
    assert(result.warned, `Missing project/reason WARN for ${name}`);
    const laterGoodResponse = await daemon.sync(good, 'wf-good');
    calls.push({ projectId: good.id, provider: 'wf-good', response: laterGoodResponse });
    expectGoodProject(laterGoodResponse);
  } finally {
    result.crashed = !running(daemon.child);
    result.evidence = [
      daemon.logName,
      daemon.logName.replace('.log', '-warnings.log'),
      `${name}-responses.json`,
    ];
    await fs.writeFile(
      path.join(proof, `${name}-responses.json`),
      JSON.stringify(calls, null, 2) + '\n'
    );
    await daemon.stop();
  }
  if (name === 'missing_dir') return { daemon, bad, good, reason };
}

async function checkStartup({ daemon, bad, good, reason }) {
  const startup = (results.startup = {
    crashed: false,
    alive_sec: 0,
    providers: [],
    trigger:
      'fixture replays startup-time requests; the public CLI has no autonomous history scheduler',
  });
  await daemon.start('startup.log');
  const readyAt = performance.now();
  try {
    // The public application's watcher is a UI consumer. Exercise its four
    // provider shapes over the restarted execution end's real control channel.
    // Every project cwd is still missing, so no real adapter can run.
    for (const [cliType, agentType] of [
      ['builtin', 'codex'],
      ['registry', 'cursor'],
      ['builtin', 'grok'],
      ['builtin', 'kimi'],
    ]) {
      const provider = { cliType, agentType };
      const response = await daemon.sync(bad, provider);
      startup.providers.push({ provider, response });
      expectFailure(response, reason, bad.id);
    }
    startup.alive_sec = await observe(daemon, readyAt);
    const goodResponse = await daemon.sync(good, 'wf-good');
    expectGoodProject(goodResponse);
    const warnings = await daemon.daemonWarnings();
    startup.warn_lines = warnings.filter(
      (line) => line.includes(bad.id) && reason.test(line)
    ).length;
    assert.equal(startup.warn_lines, 1);
    startup.evidence = [daemon.logName, daemon.logName.replace('.log', '-warnings.log')];
  } finally {
    startup.crashed = !running(daemon.child);
    await daemon.stop();
  }
}

try {
  await startEnvironment();
  const fakePath = path.join(runtime, 'fake-acp.mjs');
  await fs.writeFile(fakePath, fakeAgent);
  const restart = await runScenario(fakePath, scenarios[0]);
  await runScenario(fakePath, scenarios[1]);
  await checkStartup(restart);
} finally {
  const stopped = await Promise.allSettled([...children].map(stop));
  if (proxy) {
    proxy.closeAllConnections();
    await new Promise((resolve) => proxy.close(resolve));
  }
  if (shortPath) await fs.rm(shortPath, { recursive: true, force: true });
  if (runtime) await fs.rm(runtime, { recursive: true, force: true });
  results.cleanup_ok = stopped.every(
    (status) => status.status === 'fulfilled' && status.value === true
  );
  await fs.writeFile(path.join(proof, 'spawn.json'), JSON.stringify(results, null, 2) + '\n');
  assert(results.cleanup_ok, 'Failed to clean up all child processes');
  console.log('Cleanup OK');
}
