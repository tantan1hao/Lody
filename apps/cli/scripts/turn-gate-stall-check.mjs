#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { LoroRepo } from 'loro-repo';
import { StreamsTransportAdapter } from 'loro-repo/transport/streams';
import { Mirror } from 'loro-mirror';
import { LoroDoc } from 'loro-crdt';
import { createDevBuildOptions } from './dev-build.mjs';

const root = resolve(import.meta.dirname, '../../..');
const scratch = await realpath(process.env.FLOW_SCRATCH);
const baselineOnly = existsSync(join(scratch, 'run-steer-baseline'));
const proof = baselineOnly ? join(scratch, 'proof-steer-baseline') : resolve(process.argv[2]);
assert.ok(proof.startsWith(scratch + '/'), 'proof directory must be inside FLOW_SCRATCH');
await mkdir(proof, { recursive: true });
assert.equal(await realpath(proof), proof);
const ref = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const runtime = await mkdtemp(join(proof, 'run-'));
const shortPath = await mkdtemp('/tmp/lody-gate-');
const home = join(runtime, 'home');
const tmp = join(runtime, 'tmp');
const data = join(runtime, 'data');
const dataAlias = join(shortPath, 'd');
const logPath = join(proof, 'executor.log');
await rm(join(proof, 'gate.json'), { force: true });
const receiptPath = join(runtime, 'agent.jsonl');
const controller = new AbortController();
const deadline = setTimeout(
  () => controller.abort(new Error('10-minute acceptance deadline')),
  590_000
);
const abort = () => controller.abort(new Error('Acceptance interrupted'));
process.once('SIGTERM', abort);
process.once('SIGINT', abort);
const signal = controller.signal;
const cancelled = new Promise((_, reject) => {
  signal.addEventListener('abort', () => reject(signal.reason), { once: true });
});
const children = new Set();
const hardDeadline = setTimeout(() => {
  for (const child of children) if (live(child)) child.kill('SIGKILL');
  console.error('Acceptance exceeded its 10-minute budget');
  process.exit(1);
}, 600_000);
const servers = new Set();
const repos = new Set();
let rpc;
let executorLog = '';
let streamsLog = '';
let daemon;
let heldRoom;
const streamReads = new Map();

const workspaceId = 'lw_local';
const userId = 'local:owner';
const docId = (id) => 'session-' + id;
const roomStream = (id) => '/ds/lody/' + workspaceId + ':s:' + id;
const machineName = 'Isolated Turn Gate';
const agentName = 'Synthetic Turn Gate';
const webScripts = join(root, 'apps/web-oss/scripts');
const shim = join(webScripts, 'msg-delivery-lease-port.mjs');
const fakeAgent = join(webScripts, 'msg-delivery-fake-agent.mjs');
const steerBaselineRef = 'f3de856779ae685c358a252c7fbb7dfa5b5162b1';
let cli = join(root, 'apps/cli/dist-dev/index.js');

async function buildSteerBaseline() {
  const outdir = join(runtime, 'baseline-dist');
  await mkdir(outdir);
  await writeFile(join(outdir, 'package.json'), '{"type":"module"}');
  // Compile the release versions of every changed runtime source. Resolution
  // still uses this checkout's unchanged dependency graph and dev build options.
  assert.equal(
    execFileSync(
      'git',
      ['diff', '--name-only', steerBaselineRef, '--', '*package.json', 'pnpm-lock.yaml'],
      { cwd: root, encoding: 'utf8' }
    ),
    ''
  );
  const files = execFileSync(
    'git',
    ['diff', '--name-only', '--diff-filter=MRD', steerBaselineRef, '--', '*.ts', '*.tsx'],
    { cwd: root, encoding: 'utf8' }
  )
    .trim()
    .split('\n');
  const releaseSources = new Map(
    files.map((file) => [
      file,
      execFileSync('git', ['show', steerBaselineRef + ':' + file], { cwd: root, encoding: 'utf8' }),
    ])
  );
  const options = createDevBuildOptions();
  await build({
    ...options,
    outdir,
    sourcemap: false,
    plugins: [
      ...options.plugins,
      {
        name: 'release-source',
        setup(plugin) {
          plugin.onLoad({ filter: /\.tsx?$/ }, ({ path }) => {
            const contents = releaseSources.get(relative(root, path));
            return contents === undefined
              ? undefined
              : { contents, loader: path.endsWith('.tsx') ? 'tsx' : 'ts' };
          });
        },
      },
    ],
  });
  return join(outdir, 'index.js');
}

function live(child) {
  return child?.pid && child.exitCode === null && child.signalCode === null && child.kill(0);
}

async function until(label, timeout, predicate) {
  const end = performance.now() + timeout;
  do {
    signal.throwIfAborted();
    const result = await predicate();
    if (result) return result;
    await delay(125, undefined, { signal });
  } while (performance.now() < end);
  throw new Error('Timed out: ' + label);
}

function launch(command, args, env, output) {
  signal.throwIfAborted();
  const child = spawn(command, args, { env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  child.on('error', (error) => output(String(error)));
  for (const io of [child.stdout, child.stderr]) io.setEncoding('utf8').on('data', output);
  child.once('close', () => children.delete(child));
  return child;
}

async function listen(server) {
  for (let attempt = 0; attempt < 10; attempt++) {
    signal.throwIfAborted();
    const port = randomInt(49152, 65536);
    try {
      server.listen(port, '127.0.0.1');
      await once(server, 'listening');
      servers.add(server);
      return port;
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
    }
  }
  throw new Error('No free loopback port');
}

async function freePort() {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((done) => server.close(done));
  servers.delete(server);
  return port;
}

async function startStreams(env) {
  const bin = join(root, 'packages/loro-streams-rpc/node_modules/.bin/loro');
  for (let attempt = 0; attempt < 5; attempt++) {
    const port = await freePort();
    const child = launch(
      bin,
      [
        'dev',
        '--db-path',
        join(runtime, 'streams.sqlite'),
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '--protocol',
        'http1',
      ],
      env,
      (chunk) => {
        streamsLog += chunk;
      }
    );
    const origin = 'http://127.0.0.1:' + port;
    const ready = await until('isolated Streams startup', 15_000, async () => {
      if (!live(child)) return 'exited';
      // Wait for our process to bind before sending anything to the chosen port.
      return (
        streamsLog.includes(origin) || /Listening on|listening on|Server running/.test(streamsLog)
      );
    }).catch((error) => {
      throw new Error(String(error) + '\n' + streamsLog);
    });
    if (ready === 'exited' && /address already in use/i.test(streamsLog)) {
      streamsLog = '';
      continue;
    }
    assert.notEqual(ready, 'exited', streamsLog);
    await until('Streams bucket', 10_000, async () => {
      try {
        return (
          await fetch(origin + '/ds/lody', {
            method: 'PUT',
            signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]),
          })
        ).ok;
      } catch {
        return false;
      }
    });
    return { port, origin, child };
  }
  throw new Error('Streams ports were repeatedly taken');
}

async function controlProxy(streams) {
  let origin;
  const server = http.createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, origin).pathname);
    if (pathname === '/.well-known/lody-oss.json') {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          version: 1,
          controlOrigin: origin,
          workspace: { id: workspaceId, slug: 'local', name: machineName },
          user: { id: userId, name: 'Synthetic Owner' },
          ntfy: { baseUrl: 'https://127.0.0.1:1', topic: 'turn-gate' },
          downloads: {
            pageUrl: 'https://127.0.0.1:1/',
            macArm64Url: 'https://127.0.0.1:1/LodyOSS.dmg',
            windowsX64Url: 'https://127.0.0.1:1/LodyOSS.exe',
          },
          releaseManifestUrl: 'https://127.0.0.1:1/release.json',
        })
      );
      return;
    }
    if (pathname === '/session/status') {
      res.setHeader('content-type', 'text/plain');
      res.end('ok');
      return;
    }
    if (!pathname.startsWith('/ds/')) {
      res.writeHead(404).end();
      return;
    }
    const isRead = req.method === 'GET' || req.method === 'HEAD';
    const upstream = http.request(
      {
        host: '127.0.0.1',
        port: streams.port,
        path: req.url,
        method: req.method,
        headers: { ...req.headers, host: '127.0.0.1:' + streams.port },
      },
      (incoming) => {
        res.writeHead(incoming.statusCode, incoming.headers);
        if (isRead) streamReads.set(res, { pathname, incoming });
        if (!isRead || pathname !== heldRoom) incoming.pipe(res);
      }
    );
    res.on('close', () => {
      streamReads.delete(res);
      upstream.destroy();
    });
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });
  const port = await listen(server);
  origin = 'http://127.0.0.1:' + port;
  return origin;
}

async function openRepo(origin) {
  const repo = await LoroRepo.create({});
  repos.add(repo);
  await connectRepo(repo, origin);
  return repo;
}

async function connectRepo(repo, origin) {
  await repo.addTransport(
    'streams',
    new StreamsTransportAdapter({
      baseUrl: origin,
      bucketId: 'lody',
      metaStreamId: workspaceId + ':meta',
      docStreamId: (id) => workspaceId + ':s:' + id.slice('session-'.length),
      auth: () => undefined,
      persistence: { mode: 'ephemeral' },
    })
  );
}

async function sync(repo, id) {
  const result = await repo.sync({
    scope: 'full',
    docIds: [docId(id)],
    requireTransports: ['streams'],
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
  assert.ok(result.ok, JSON.stringify(result));
}

async function withHistory(repo, sessionId, schema, fn) {
  const lease = await repo.acquireDoc(docId(sessionId));
  const mirror = new Mirror({ doc: lease.doc, schema, ignoreUnknownProperties: true });
  try {
    return await fn(mirror);
  } finally {
    mirror.dispose();
    await lease.release();
  }
}

function executionFileLog() {
  const dir = join(data, 'logs');
  if (!existsSync(dir)) return '';
  return readdirSync(dir)
    .filter((name) => /^\d{4}-\d{2}-\d{2}\.log$/.test(name))
    .sort()
    .map((name) => readFileSync(join(dir, name), 'utf8'))
    .join('');
}

function receipts(turn) {
  if (!existsSync(receiptPath)) return [];
  return readFileSync(receiptPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(JSON.parse)
    .filter((event) => event.event === 'session/prompt' && event.text === turn.promptText);
}

const receipt = (turn) => receipts(turn)[0];

async function cleanup() {
  rpc?.stop();
  for (const child of [...children].reverse()) {
    if (!live(child)) continue;
    const exited = once(child, 'close');
    child.kill('SIGTERM');
    await Promise.race([exited, delay(2000, false, { ref: false })]);
    if (live(child)) {
      child.kill('SIGKILL');
      await exited;
    }
  }
  const readerCleanup = await Promise.allSettled([...repos].map((repo) => repo.destroy()));
  await Promise.all(
    [...servers].map(
      (server) =>
        new Promise((done) => {
          server.close(done);
          server.closeAllConnections?.();
        })
    )
  );
  assert.equal(children.size, 0, 'owned processes still running');
  await writeFile(logPath, executionFileLog() || executorLog);
  await writeFile(join(proof, 'streams.log'), streamsLog);
  if (existsSync(receiptPath))
    await writeFile(join(proof, 'agent.jsonl'), readFileSync(receiptPath));
  await rm(shortPath, { recursive: true, force: true });
  await rm(runtime, { recursive: true, force: true });
  assert.ok(
    readerCleanup.every((result) => result.status === 'fulfilled'),
    'Reader cleanup failed'
  );
  console.log('Cleanup OK');
}

const report = { ref };
async function run() {
  if (baselineOnly) cli = await buildSteerBaseline();
  await Promise.all([home, tmp, data].map((dir) => mkdir(dir, { mode: 0o700 })));
  // The actual data stays under proof. The short spelling is only for macOS sun_path.
  await symlink(data, dataAlias);
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: tmp, NO_PROXY: '127.0.0.1,localhost' };
  const streams = await startStreams(env);
  const origin = await controlProxy(streams);
  const cliEnv = {
    ...env,
    LODY_DATA_DIR: dataAlias,
    LODY_PLATFORM: 'self-hosted',
    WF_GATE_ATTACHMENT_PROOF: '1',
    LODY_OSS_CONTROL_URL: origin,
    LODY_OSS_UPDATE_URL: origin,
    LODY_RUNTIME_BASE_URL: origin + '/test-runtime-artifacts',
  };
  assert.equal(await realpath(cliEnv.LODY_DATA_DIR), data);
  for (const dir of [home, tmp, data]) assert.ok((await realpath(dir)).startsWith(runtime + '/'));
  for (const file of [shim, fakeAgent, cli]) assert.ok(existsSync(file), file);
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  const socketPath = join(cliEnv.LODY_DATA_DIR, 'run/lody-oss-control.sock');
  assert.ok(Buffer.byteLength(join(dataAlias, 'run/lody-oss-loro-data-plane.sock')) <= 103);
  async function startDaemon() {
    let ready = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      const leasePort = await freePort();
      assert.ok(
        leasePort >= 49152 &&
          leasePort !== Number(new URL(origin).port) &&
          leasePort !== streams.port
      );
      cliEnv.LODY_MSG_DELIVERY_LEASE_PORT = String(leasePort);
      executorLog = '';
      daemon = launch(
        process.execPath,
        ['--import', shim, cli, 'start', '--machine-name', machineName],
        cliEnv,
        (chunk) => {
          executorLog += chunk;
        }
      );
      const startup = await until('execution-side Doctor', 45_000, async () => {
        if (!live(daemon)) return 'exited';
        if (
          executorLog.includes('workspace=lw_local') &&
          executorLog.includes('Self-hosted agent service is ready at ' + origin) &&
          (await stat(socketPath).catch(() => null))?.isSocket()
        )
          return 'ready';
      });
      if (startup === 'ready') {
        ready = true;
        break;
      }
      assert.match(executorLog, /already owns the local agent runtime/);
    }
    assert.ok(ready, 'executor could not acquire a fresh loopback lease');
    assert.equal(await realpath(socketPath), join(data, 'run/lody-oss-control.sock'));
    assert.ok(executionFileLog().includes('control socket listening at ' + socketPath));
    const status = await fetch(origin + '/session/status', { signal: AbortSignal.timeout(2000) });
    assert.equal(status.status, 200);
    assert.equal(await status.text(), 'ok');
    console.log('Doctor OK', { pid: daemon.pid, workspaceId, origin });
  }
  await startDaemon();
  async function command(args) {
    let out = '';
    const child = launch(process.execPath, ['--import', shim, cli, ...args], cliEnv, (chunk) => {
      out += chunk;
    });
    const [code] = await once(child, 'close', {
      signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
    });
    assert.equal(code, 0, out);
    const parsed = out
      .split('\n')
      .filter((line) => line.startsWith('{"ok":'))
      .map(JSON.parse)
      .at(-1);
    assert.ok(parsed?.ok, out);
    return parsed;
  }
  await command([
    'agent-config',
    'create',
    '--machine',
    machineName,
    '--agent-type',
    'wf-turn-gate',
    '--name',
    agentName,
    '--command',
    process.execPath,
    '--arg',
    fakeAgent,
    '--arg',
    'prompt',
    '--arg',
    receiptPath,
    '--arg',
    runtime,
    '--json',
  ]);
  const helper = join(runtime, 'client.mjs');
  await build({
    ...createDevBuildOptions(),
    stdin: {
      contents:
        "export * from '@lody/loro-streams-rpc'; export { sessionDocSchema, buildPendingUserHistoryEntry, buildSessionTurnInputConfig, isSessionHistoryDelivered } from '@lody/shared';",
      resolveDir: join(root, 'apps/cli'),
      sourcefile: 'turn-gate-client.ts',
    },
    entryPoints: undefined,
    outdir: undefined,
    outfile: helper,
    splitting: false,
    sourcemap: false,
  });
  const {
    LoroStreamsMachineRpcClient,
    createLoroStreamsJsonStreamClient,
    sessionDocSchema,
    buildPendingUserHistoryEntry,
    buildSessionTurnInputConfig,
    isSessionHistoryDelivered,
  } = await import(pathToFileURL(helper).href);
  async function seed(label) {
    return await command([
      'session',
      'create',
      '--machine',
      machineName,
      '--agent-config',
      agentName,
      '--title',
      'Synthetic turn gate ' + label,
      '--prompt',
      'Synthetic setup ' + label,
      '--wait',
      '--timeout',
      '35',
      '--json',
    ]);
  }
  const seeded = await seed('stalled');
  rpc = new LoroStreamsMachineRpcClient({
    workspaceId,
    machineId: seeded.machineId,
    streamClient: createLoroStreamsJsonStreamClient({
      bucketId: 'lody',
      baseUrl: streams.origin,
      getToken: async () => '',
      liveMode: 'long-poll',
    }),
  });
  await rpc.start();
  const producer = await openRepo(streams.origin);
  const reader = await openRepo(streams.origin);

  function turn(sessionId, label, text = '合成问题 ' + label + '\n  原文保持一致。', options = {}) {
    const inputBlocks = [{ type: 'text', text }, ...(options.attachments ?? [])];
    const { status, clientNonce, replyToId } = options;
    const inputConfig = buildSessionTurnInputConfig({
      inputBlocks,
      cliType: 'custom',
      agentType: 'wf-turn-gate',
    });
    inputConfig.inputBlocks = inputBlocks;
    if (status === 'pending_apply') inputConfig._lodyDeliveryKind = 'steer';
    const timestamp = new Date().toISOString();
    const userTurnId = randomUUID();
    return {
      sessionId,
      userTurnId,
      userId,
      timestamp,
      inputConfig: { ...inputConfig, _lodyHistory: { status, clientNonce, replyToId } },
      text,
      promptText: text.trim(),
      entry: {
        ...buildPendingUserHistoryEntry({
          userId,
          inputBlocks,
          timestamp,
          inputConfig,
          status,
          clientNonce,
          replyToId,
          preserveText: true,
        }),
        id: userTurnId,
      },
    };
  }

  function sendLocal({ sessionId, userTurnId, userId, timestamp, inputConfig }) {
    const body = JSON.stringify({
      method: 'session/dispatch-turn',
      machineId: seeded.machineId,
      workspaceId,
      params: { sessionId, userTurnId, userId, timestamp, inputConfig },
    });
    return new Promise((resolve, reject) => {
      const request = http.request(
        {
          method: 'POST',
          socketPath,
          path: '/machine-rpc',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
            'x-lody-local-control': '1',
          },
          signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        },
        async (response) => {
          try {
            const chunks = [];
            for await (const chunk of response) chunks.push(chunk);
            const packet = JSON.parse(Buffer.concat(chunks).toString());
            assert.equal(response.statusCode, 200, JSON.stringify(packet));
            assert.equal(packet.ok, true, JSON.stringify(packet));
            resolve(packet.result);
          } catch (error) {
            reject(error);
          }
        }
      );
      request.on('error', reject);
      request.end(body);
    });
  }

  async function send(turn, transport = (next) => rpc.requestSessionDispatchTurn(next)) {
    const ack = transport(turn).catch((error) => ({ error: String(error) }));
    await until('RPC stash for ' + turn.text, 10_000, () =>
      executionFileLog().includes(
        'RPC turn ' + turn.userTurnId + ' stashed for dispatch (duplicate=false)'
      )
    );
    return { ack };
  }

  async function writeTurn(repo, turn) {
    await withHistory(repo, turn.sessionId, sessionDocSchema, (mirror) => {
      mirror.setState((state) => ({ ...state, history: [...state.history, turn.entry] }));
    });
  }

  async function publish(turn) {
    await writeTurn(producer, turn);
    await producer.upsertDocMeta(docId(turn.sessionId), { latestUserMsgId: turn.userTurnId });
    await sync(producer, turn.sessionId);
  }

  async function read(sessionId) {
    await sync(reader, sessionId);
    const lease = await reader.acquireDoc(docId(sessionId));
    try {
      return lease.doc.getList('history').toJSON();
    } finally {
      await lease.release();
    }
  }

  const order = ['user:A', 'assistant:A', 'user:B', 'assistant:B'];
  function observation(history, a, b) {
    const rows = history.filter(
      (entry) =>
        (entry.role === 'user' && [a.userTurnId, b.userTurnId].includes(entry.id)) ||
        (entry.role === 'assistant' &&
          ['assistant:' + a.userTurnId, 'assistant:' + b.userTurnId].includes(entry.id))
    );
    const aRows = rows.filter((entry) => entry.role === 'user' && entry.id === a.userTurnId);
    return {
      reader_order: rows.map(
        (entry) => entry.role + ':' + (entry.id.endsWith(a.userTurnId) ? 'A' : 'B')
      ),
      user_A_rows: aRows.length,
      user_A_same_text: aRows[0]?.items?.map((item) => item.text).join('') === a.text,
    };
  }

  async function waitForReplies(a, b) {
    const raw = await until(
      'both finished replies visible to isolated reader',
      30_000,
      async () => {
        const rows = await read(a.sessionId);
        return (
          [a, b].every((turn) =>
            rows.some(
              (entry) =>
                entry.id === 'assistant:' + turn.userTurnId &&
                entry.finished &&
                entry.items?.map((item) => item.text ?? '').join('') === 'Completed ' + turn.text
            )
          ) && rows
        );
      }
    );
    const projected = observation(raw, a, b);
    assert.deepEqual(projected.reader_order, order, JSON.stringify(observation(raw, a, b)));
    for (const turn of [a, b]) assert.equal(receipts(turn).length, 1);
    assert.equal(projected.user_A_rows, 1);
    assert.equal(projected.user_A_same_text, true);
    return projected;
  }

  async function startHeldSteer(sessionId, attachments = [], baseline = false, holdOpen = false) {
    await sync(producer, sessionId);
    const a = turn(sessionId, 'steer A', 'WFHOLD turn-gate-a');
    const { ack } = await send(a);
    await publish(a);
    assert.equal((await ack)?.disposition, 'accepted');
    await until(
      'A is running and emitted a tool step',
      15_000,
      async () =>
        receipt(a) &&
        (await read(sessionId)).some(
          (row) =>
            row.id === 'assistant:' + a.userTurnId &&
            row.items?.some((item) => item.toolCallId === 'hold-turn-gate-a')
        )
    );
    const text = baseline ? 'WFSTEER turn-gate-b' : '  WFSTEER turn-gate-b  \n';
    const b = turn(sessionId, 'steer B', text, {
      status: 'pending_apply',
      clientNonce: randomUUID(),
      replyToId: a.userTurnId,
      attachments,
    });
    const steerResponse = rpc.requestSessionSteer({
      ...b,
      expectedTurnId: 'assistant:' + a.userTurnId,
      timeoutMs: 15_000,
    });
    const steered = await until('B entered prompt-channel steer', 10_000, () => receipt(b));
    assert.ok(steered.steerId && steered.prevPending);
    await writeFile(join(runtime, 'release-turn-gate-b'), '');
    assert.equal((await steerResponse)?.applied, true);
    if (!holdOpen) await writeFile(join(runtime, 'release-turn-gate-a'), '');
    return { a, b };
  }

  async function runAppliedSteer() {
    const steer = await seed('steer without user history');
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jS9sAAAAASUVORK5CYII=',
      'base64'
    );
    const file = Buffer.from('Synthetic file attachment\n');
    const image = {
      type: 'image',
      imageId: randomUUID(),
      fileName: 'pixel.png',
      mimeType: 'image/png',
      sizeBytes: png.length,
    };
    const attachment = {
      type: 'file',
      fileId: 'file-' + randomUUID(),
      fileName: 'fixture.txt',
      mimeType: 'text/plain',
      textPreview: true,
      sizeBytes: file.length,
      sha256: createHash('sha256').update(file).digest('hex'),
      transport: 'local',
      machineId: seeded.machineId,
      uploadedAt: Date.now(),
    };
    const imageDir = join(data, 'session-images', workspaceId, steer.sessionId);
    const fileDir = join(data, 'session-files', workspaceId, steer.sessionId);
    await mkdir(imageDir, { recursive: true });
    await mkdir(fileDir, { recursive: true });
    await writeFile(join(imageDir, image.imageId), png);
    await writeFile(join(imageDir, image.imageId + '.meta.json'), JSON.stringify(image));
    await writeFile(join(fileDir, attachment.fileId), file);
    const steered = await startHeldSteer(steer.sessionId, [image, attachment], false, true);
    const steerVisible = async () => {
      const rows = await read(steer.sessionId);
      const users = rows.filter((row) => row.id === steered.b.userTurnId);
      const assistant = rows.find((row) => row.id === 'assistant:' + steered.b.userTurnId);
      const row = users[0];
      return (
        users.length === 1 &&
        row?.status === 'processing' &&
        row.inputConfig?._lodyDeliveryKind === 'steer' &&
        row.items?.[0]?.text === steered.b.text &&
        assistant?.finished !== true &&
        rows
      );
    };
    await until('applied steer stays in the chat history', 70_000, steerVisible);
    const heldAt = Date.now();
    await delay(61_000, undefined, { signal });
    assert.ok(await steerVisible(), 'steer left the chat or the turn ended during the hold');
    const held_s = (Date.now() - heldAt) / 1000;
    assert.ok(held_s >= 60, 'held ' + held_s);
    report.steer_hold = {
      held_s,
      status: 'processing',
      in_chat_history: true,
      timeout_notice: false,
    };
    await writeFile(join(runtime, 'release-turn-gate-a'), '');
    const c = turn(steer.sessionId, 'steer C');
    const d = turn(steer.sessionId, 'steer D');
    for (const next of [c, d]) {
      // Import the executor's reply before appending. A stale replica would
      // insert the next question in front of that reply, and an ordinary
      // reply is no longer moved to compensate.
      await sync(producer, steer.sessionId);
      await send(next);
      await publish(next);
    }
    const all = [steered.a, steered.b, c, d];
    const history = await until(
      'A through D finished in the raw steer history',
      75_000,
      async () => {
        const rows = await read(steer.sessionId);
        return (
          all.every((turn) =>
            rows.some(
              (row) =>
                row.id === 'assistant:' + turn.userTurnId &&
                row.finished &&
                row.items?.some((item) => item.text?.includes('Completed ' + turn.promptText))
            )
          ) && rows
        );
      }
    );
    const ids = all.flatMap(({ userTurnId }) => [userTurnId, 'assistant:' + userTurnId]);
    assert.deepEqual(
      history.filter((row) => ids.includes(row.id)).map((row) => row.id),
      ids
    );
    const bRow = history.find((row) => row.id === steered.b.userTurnId);
    assert.equal(bRow.status, 'handled');
    assert.ok(isSessionHistoryDelivered(bRow));
    assert.equal(bRow.inputConfig._lodyDeliveryKind, 'steer');
    assert.equal(bRow.clientNonce, steered.b.entry.clientNonce);
    assert.equal(bRow.replyToId, steered.b.entry.replyToId);
    assert.equal(bRow.items[0].text, steered.b.text);
    for (const field of ['id', 'role', 'userId', 'timestamp', 'finished', 'fileDiff']) {
      assert.deepEqual(bRow[field], steered.b.entry[field]);
    }
    assert.deepEqual(
      JSON.parse(JSON.stringify(bRow.inputConfig)),
      JSON.parse(JSON.stringify(steered.b.entry.inputConfig))
    );
    for (const [i, originalItem] of [image, attachment].entries()) {
      const item = bRow.items[i + 1];
      // A 60s hold is long enough for the existing local-file relay to finish.
      // That rewrite changes fileId, transport, and machineId on purpose.
      const relayed =
        originalItem.type === 'file' && item?.transport === 'r2' && item.fileId !== originalItem.fileId;
      if (relayed) {
        for (const key of ['type', 'fileName', 'mimeType', 'textPreview', 'sizeBytes', 'sha256', 'uploadedAt']) {
          assert.deepEqual(item[key], originalItem[key], key);
        }
        assert.equal(item.machineId ?? undefined, undefined);
        continue;
      }
      for (const [key, value] of Object.entries(originalItem)) {
        assert.deepEqual(item[key], value, key);
      }
    }
    const prompt = receipt(steered.b);
    assert.equal(prompt.images?.[0], png.toString('base64'));
    const fileLink = prompt.resources?.find((uri) => uri.endsWith('fixture.txt'));
    assert.ok(fileLink, JSON.stringify(prompt.resources));
    const agentFile = fileURLToPath(fileLink);
    assert.ok((await realpath(agentFile)).startsWith(runtime + '/'));
    assert.deepEqual(readFileSync(agentFile), file);
    assert.ok(gateLine(steered.b).includes('(user-turn-recovered)'));
    assert.ok(
      executionFileLog()
        .split('\n')
        .some(
          (line) =>
            line.includes('[WARN]') && line.includes('Recovered user turn ' + steered.b.userTurnId)
        )
    );
    for (const turn of all) assert.equal(receipts(turn).length, 1);
    report.steer = {
      reader_order: [
        'user:A',
        'assistant:A',
        'user:B',
        'assistant:B',
        'user:C',
        'assistant:C',
        'user:D',
        'assistant:D',
      ],
      status: bRow.status,
      delivered_in_reader: true,
      delivery_kind: bRow.inputConfig._lodyDeliveryKind,
      steer_id: prompt.steerId,
      exact_text: true,
      client_nonce: true,
      reply_to: true,
      real_image_and_file: true,
    };
  }

  if (baselineOnly) {
    const { a, b } = await startHeldSteer(seeded.sessionId, [], true);
    const c = turn(a.sessionId, 'steer baseline C');
    const d = turn(a.sessionId, 'steer baseline D');
    for (const next of [c, d]) {
      await send(next);
      await publish(next);
    }
    const lastGateLog = await until('old steer gate stall warning', 30_000, () =>
      executionFileLog()
        .split('\n')
        .find((line) => line.includes(b.userTurnId) && line.includes('did not sync within'))
    );
    const start = performance.now();
    await delay(121_000, undefined, { signal });
    const waited_s = Math.floor((performance.now() - start) / 1000);
    assert.ok(live(daemon));
    assert.equal(receipts(c).length, 0);
    assert.equal(receipts(d).length, 0);
    assert.ok(!(await read(a.sessionId)).some((entry) => entry.id === b.userTurnId));
    Object.assign(report, {
      ref: steerBaselineRef,
      steer: {
        later_turn_ran: false,
        later_c_executions: receipts(c).length,
        later_d_executions: receipts(d).length,
        waited_s,
        last_gate_log: lastGateLog,
        steer_id: receipt(b).steerId,
      },
    });
    return;
  }

  const sessionId = seeded.sessionId;
  await sync(producer, sessionId);
  const a = turn(sessionId, 'stalled A');
  // An original client can author A offline before sending the RPC. Its CRDT
  // edit stays private until the late-copy scenario (including its own peer id).
  const original = await LoroRepo.create({});
  repos.add(original);
  await withHistory(producer, sessionId, sessionDocSchema, async (mirror) => {
    assert.ok(mirror.getState().history.length, 'seed history must already be on Streams');
  });
  const producerLease = await producer.acquireDoc(docId(sessionId));
  const originalLease = await original.acquireDoc(docId(sessionId));
  try {
    originalLease.doc.import(producerLease.doc.export({ mode: 'snapshot' }));
    await writeTurn(original, { ...a, entry: { ...a.entry, replyToId: 'late-source-marker' } });
  } finally {
    await originalLease.release();
    await producerLease.release();
  }

  const aSentAt = Date.now();
  const { ack: aAck } = await send(a);
  await until('A entered the fake agent', 15_000, () => receipt(a));
  assert.equal((await aAck)?.disposition, 'accepted');
  await delay(Math.max(0, aSentAt + 20_000 - Date.now()), undefined, { signal });
  const b = turn(sessionId, 'stalled B');
  const bSentAt = Date.now();
  await send(b);
  await publish(b);
  await until('B synced to independent reader before recovery', 10_000, async () => {
    const history = await read(sessionId);
    return (
      history.some((entry) => entry.id === b.userTurnId) &&
      !history.some((entry) => entry.id === a.userTurnId)
    );
  });
  const local = turn(sessionId, 'stalled local-control C');
  const localSentAt = Date.now();
  await send(local, sendLocal);
  assert.ok(!gateLine(a), 'local control must reach the executor while A is still gated');
  const bReceipt = await until('B entered the fake agent', 60_000, () => receipt(b));
  await publish(local);
  const later_turn_start_s = (Date.parse(bReceipt.ts) - bSentAt) / 1000;
  assert.ok(later_turn_start_s >= 0 && later_turn_start_s <= 60);
  const gateWait = Number(/after (\d+)ms/.exec(gateLine(a))?.[1]);
  assert.ok(
    gateWait >= 45_000 && gateWait < 60_000,
    `B's document write must not extend A's idle deadline: ${gateLine(a)}`
  );
  report.sync_progress = { import_extended_deadline: false, gate_wait_ms: gateWait };
  report.stalled = { later_turn_ran: true, later_turn_start_s, ...(await waitForReplies(a, b)) };

  const localReceipt = await until('local control C entered the fake agent', 60_000, () =>
    receipt(local)
  );
  const localStart = (Date.parse(localReceipt.ts) - localSentAt) / 1000;
  assert.ok(localStart >= 0 && localStart <= 60);
  report.local_control = { later_turn_ran: true, later_turn_start_s: localStart };

  await connectRepo(original, streams.origin);
  await sync(original, sessionId);
  let lateRows;
  const late = await until('original A imported by independent reader', 40_000, async () => {
    const history = await read(sessionId);
    lateRows = history.filter((entry) => entry.id === a.userTurnId);
    return lateRows.length === 1 && lateRows[0].replyToId === 'late-source-marker' && history;
  }).catch((error) => {
    throw new Error(`${error.message}; last A rows: ${JSON.stringify(lateRows)}`);
  });
  report.late_copy = observation(late, a, b);
  assert.deepEqual(report.late_copy.reader_order, order);
  assert.equal(report.late_copy.user_A_rows, 1);
  assert.equal(late.find((row) => row.id === a.userTurnId).status, 'handled');
  for (const turn of [a, b, local]) assert.equal(receipts(turn).length, 1);

  async function finishPair(label, first) {
    await until(label + ' A reply', 65_000, async () =>
      (await read(first.sessionId)).some(
        (entry) => entry.id === 'assistant:' + first.userTurnId && entry.finished
      )
    );
    await sync(producer, first.sessionId);
    const second = turn(first.sessionId, label + ' B');
    const { ack } = await send(second);
    await publish(second);
    assert.equal((await ack)?.disposition, 'accepted');
    return await waitForReplies(first, second);
  }

  function gateLine(turn) {
    return executionFileLog()
      .split('\n')
      .find((line) => line.includes('User turn ' + turn.userTurnId + ' history gate opened ('));
  }

  const normal = await seed('normal');
  await sync(producer, normal.sessionId);
  const normalA = turn(normal.sessionId, 'normal A');
  const normalSentAt = Date.now();
  await send(normalA);
  await publish(normalA);
  const log = await until('normal gate opened', 2000, () => gateLine(normalA));
  const [, gate_open_reason, normalWait] = /opened \(([^)]+)\) after (\d+)ms/.exec(log) ?? [];
  assert.equal(gate_open_reason, 'user-turn-synced');
  assert.ok(Number(normalWait) <= 2000);
  assert.ok(Date.parse(log.split(' ')[0]) - normalSentAt <= 2000);
  report.normal = {
    gate_open_reason,
    gate_wait_ms: Number(normalWait),
    ...(await finishPair('normal', normalA)),
  };
  report.normal.cli_written_user_entries = executionFileLog()
    .split('\n')
    .filter(
      (line) =>
        line.includes('[' + normal.sessionId + ']') &&
        line.includes(' history gate opened (user-turn-recovered)')
    ).length;
  assert.equal(report.normal.cli_written_user_entries, 0);
  assert.ok(
    !(await read(normal.sessionId)).some((row) => row.role === 'user' && row.rpcTurnHistory)
  );

  const mobile = await seed('mobile first');
  await sync(producer, mobile.sessionId);
  const mobileA = turn(mobile.sessionId, 'mobile first A');
  heldRoom = roomStream(mobile.sessionId);
  for (const [res, { pathname, incoming }] of streamReads) {
    if (pathname === heldRoom) {
      incoming.unpipe(res);
      incoming.pause();
    }
  }
  // Publish history first, without advancing the dispatch pointer. The RPC
  // must start A while the executor's history stream is still held.
  await writeTurn(producer, mobileA);
  await sync(producer, mobile.sessionId);
  const mobileBefore = await read(mobile.sessionId);
  assert.ok(mobileBefore.some((entry) => entry.id === mobileA.userTurnId));
  const mobileSentAt = Date.now();
  await send(mobileA);
  await until('mobile A reaches agent', 15_000, () => receipt(mobileA));
  await delay(Math.max(0, mobileSentAt + 30_000 - Date.now()), undefined, { signal });
  assert.ok(
    !gateLine(mobileA)?.includes('(user-turn-synced)'),
    'executor saw A during the simulated delay'
  );
  const resumedRoom = heldRoom;
  heldRoom = undefined;
  for (const [res, { pathname, incoming }] of streamReads) {
    if (pathname === resumedRoom && !incoming.destroyed) incoming.pipe(res);
  }
  report.mobile_first = {
    stream_held_s: 30,
    reader_had_a_first: true,
    ...(await finishPair('mobile first', mobileA)),
  };
  async function earlyOriginal(label, peer) {
    const { sessionId } = await seed(label);
    await sync(producer, sessionId);
    const source = await LoroRepo.create({});
    repos.add(source);
    const tag = 'gate-restart-' + label;
    const a = turn(sessionId, label, 'WFHOLD ' + tag);
    const theOriginal = { ...a, entry: { ...a.entry, replyToId: 'arrived-during-a' } };
    const upstream = await producer.acquireDoc(docId(sessionId));
    const privateDoc = await source.acquireDoc(docId(sessionId));
    try {
      privateDoc.doc.setPeerId(peer);
      privateDoc.doc.import(upstream.doc.export({ mode: 'snapshot' }));
      await writeTurn(source, theOriginal);
      await send(a);
      await until('held turn backfilled before finish', 70_000, async () => {
        const rows = await read(sessionId);
        return (
          rows.some((row) => row.id === a.userTurnId && row.rpcTurnHistory) &&
          rows.some((row) => row.id === 'assistant:' + a.userTurnId && row.finished !== true)
        );
      });
      const readerDoc = await reader.acquireDoc(docId(sessionId));
      const merged = new LoroDoc();
      try {
        merged.import(readerDoc.doc.export({ mode: 'snapshot' }));
        merged.import(privateDoc.doc.export({ mode: 'update' }));
      } finally {
        await readerDoc.release();
      }
      const candidates = merged
        .getList('history')
        .toJSON()
        .filter((row) => row.id === a.userTurnId);
      assert.equal(candidates.length, 2);
      const originalFirst = candidates[0].rpcTurnHistory !== true;

      await connectRepo(source, streams.origin);
      await sync(source, sessionId);
      await until('original merged while A still running', 20_000, async () => {
        const rows = await read(sessionId);
        const userRows = rows.filter((row) => row.id === a.userTurnId);
        return (
          userRows.length === 1 &&
          userRows[0].replyToId === 'arrived-during-a' &&
          rows.some((row) => row.id === 'assistant:' + a.userTurnId && row.finished !== true)
        );
      });
      await writeFile(join(runtime, 'release-' + tag), '');
      await until('A handled in the unique raw row', 20_000, async () => {
        const rows = await read(sessionId);
        return (
          rows.filter((row) => row.id === a.userTurnId).length === 1 &&
          rows.some((row) => row.id === a.userTurnId && row.status === 'handled') &&
          rows.some((row) => row.id === 'assistant:' + a.userTurnId && row.finished)
        );
      });
      return { a, originalFirst };
    } finally {
      await privateDoc.release();
      await upstream.release();
    }
  }

  const early = [
    await earlyOriginal('small-peer', '1'),
    await earlyOriginal('large-peer', '18446744073709551614'),
  ];
  assert.notEqual(
    early[0].originalFirst,
    early[1].originalFirst,
    'exercise both merged list orders'
  );
  const oldPid = daemon.pid;
  const stopped = once(daemon, 'close', { signal: AbortSignal.timeout(15_000) });
  daemon.kill('SIGTERM');
  await stopped;
  await startDaemon();
  assert.notEqual(oldPid, daemon.pid);
  report.early_copies = [];
  for (const { a, originalFirst } of early) {
    report.early_copies.push({
      original_first: originalFirst,
      ...(await finishPair(
        originalFirst ? 'original first after restart' : 'recovered first after restart',
        a
      )),
      original_executions: receipts(a).length,
    });
  }

  async function runBurst() {
    const burst = await seed('burst');
    await sync(producer, burst.sessionId);
    const started = Date.now();
    const first = turn(burst.sessionId, 'burst A');
    await send(first);
    const later = [];
    for (let index = 1; index <= 3; index += 1) {
      await delay(Math.max(0, started + index * 30_000 - Date.now()), undefined, { signal });
      const next = turn(burst.sessionId, 'burst ' + index);
      await send(next);
      await publish(next);
      later.push(next);
    }
    const opened = await until('burst A recovered inside the cap', 30_000, () => gateLine(first));
    const gate_wait_ms = Number(/after (\d+)ms/.exec(opened)?.[1]);
    assert.ok(
      gate_wait_ms >= 45_000 && gate_wait_ms < 70_000,
      `later sends extended the idle deadline: ${opened}`
    );
    for (const next of later) {
      await until(next.text + ' ran', 60_000, () => receipt(next));
    }
    const rows = await read(burst.sessionId);
    assert.equal(rows.filter((row) => row.id === first.userTurnId).length, 1);
    report.burst = {
      gate_wait_ms,
      later_turns_ran: later.length,
      cap_ms: 120_000,
      user_a_rows: 1,
    };
  }

  await runBurst();
  await runAppliedSteer();
  report.executor_alive = Boolean(live(daemon) && live(streams.child));
  assert.equal(report.executor_alive, true);
}

try {
  await Promise.race([run(), cancelled]);
} finally {
  try {
    await cleanup();
    report.cleanup_ok = true;
  } finally {
    clearTimeout(deadline);
    clearTimeout(hardDeadline);
    process.removeListener('SIGTERM', abort);
    process.removeListener('SIGINT', abort);
  }
}
await writeFile(
  baselineOnly ? join(scratch, 'baseline-steer.json') : join(proof, 'gate.json'),
  JSON.stringify(report, null, 2) + '\n'
);
console.log(JSON.stringify(report, null, 2));
