import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import net from 'node:net';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '../../..');
const require = createRequire(join(root, 'packages/components/package.json'));
export const { chromium, expect } = require('@playwright/test');

export const workspaceId = 'lw_local';
export const machineId = '00000000-0000-4000-8000-000000000010';
const userId = 'local:owner';
const NL = '\n';

export async function createBackgroundTaskFixture({ dist, proof, tasksDir, prepare, drive }) {
  const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
  }).trim();
  const build = await readFile(join(dist, 'index.html'), 'utf8');
  assert.ok(
    build.includes('name="lody-commit" content="' + commit + '"'),
    'Build must match current HEAD'
  );
  await mkdir(proof, { recursive: true });

  // Bundle the helper from source so the check always exercises the current code.
  const webRequire = createRequire(join(root, 'apps/web-oss/package.json'));
  const viteDir = dirname(webRequire.resolve('vite'));
  const esbuild = createRequire(join(viteDir, 'package.json'))('esbuild');
  const helperPath = join(root, 'apps/web-oss/node_modules/.cache/bg-tasks-check-helper.mjs');
  await mkdir(dirname(helperPath), { recursive: true });
  await esbuild.build({
    entryPoints: [join(root, 'apps/web-oss/scripts/bg-tasks-check-helper.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: helperPath,
    logLevel: 'warning',
  });
  const helper = await import(pathToFileURL(helperPath).href);
  async function freePort() {
    return await new Promise((resolvePort) => {
      const server = net.createServer();
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        const value = typeof address === 'object' && address ? address.port : 0;
        server.close(() => resolvePort(value));
      });
    });
  }

  const port = await freePort();
  assert.ok(port > 0, 'could not pick a local port');
  const streamsPort = port + 1;
  const backendOrigin = 'http://127.0.0.1:' + port;
  const streamsOrigin = 'http://127.0.0.1:' + streamsPort;
  let tlsPort = 0;
  for (
    let attempt = 0;
    attempt < 8 && (tlsPort === 0 || tlsPort === port || tlsPort === streamsPort);
    attempt++
  ) {
    tlsPort = await freePort();
  }
  assert.ok(
    tlsPort > 0 && tlsPort !== port && tlsPort !== streamsPort,
    'could not pick a TLS port'
  );
  const origin = 'https://127.0.0.1:' + tlsPort;

  const fixtureDir = await mkdtemp(join(proof, '.fixture-'));
  const board = join(fixtureDir, 'board.json');
  await writeFile(board, JSON.stringify({ wfBoard: { at: 0, cards: [], holds: [] } }));

  const child = spawn('bash', ['scripts/dev-mobile-full.sh'], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      LODY_BOARD_JSON: board,
      LODY_DEV_ATTACH_CLIENT: '1',
      LODY_DEV_DIST_DIR: dist,
      LODY_DEV_LORO_BIN: join(root, 'packages/loro-streams-rpc/node_modules/.bin/loro'),
      LODY_DEV_FAKE_AUTH: '1',
      WF_PORT_BASE: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  const stopFixture = async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([closed, delay(10_000)]);
    }
  };
  let stdout = '';
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
  });
  const ready = new Promise((resolveEntry, reject) => {
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
      if (stdout.includes('mobile full entry: ' + backendOrigin + NL)) resolveEntry();
    });
    void closed.then(([code, signal]) =>
      reject(new Error('Web fixture exited (' + (code ?? signal) + ')' + NL + stdout + stderr))
    );
  });

  /** Local HTTPS/2 terminator in front of the http web fixture. */
  async function startH2Proxy() {
    const backend = new URL(backendOrigin);
    const keyPath = join(fixtureDir, 'key.pem');
    const certPath = join(fixtureDir, 'cert.pem');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '2',
        '-nodes',
        '-subj',
        '/CN=127.0.0.1',
        '-addext',
        'subjectAltName=IP:127.0.0.1,DNS:localhost',
      ],
      { stdio: 'ignore' }
    );
    const server = http2.createSecureServer(
      { key: await readFile(keyPath), cert: await readFile(certPath), allowHTTP1: true },
      (req, res) => {
        const target = new URL(req.url, backend);
        const headers = { ...req.headers };
        for (const name of Object.keys(headers)) {
          if (name.startsWith(':')) delete headers[name];
        }
        for (const name of ['connection', 'keep-alive', 'proxy-connection', 'upgrade', 'host']) {
          delete headers[name];
        }
        headers.host = backend.host;
        const proxyReq = http.request(target, { method: req.method, headers }, (proxyRes) => {
          const resHeaders = { ...proxyRes.headers };
          for (const name of ['connection', 'keep-alive', 'transfer-encoding']) {
            delete resHeaders[name];
          }
          if (target.pathname === '/.well-known/lody-oss.json') {
            const chunks = [];
            proxyRes.on('data', (chunk) => chunks.push(chunk));
            proxyRes.on('end', () => {
              try {
                const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                parsed.controlOrigin = origin;
                const body = JSON.stringify(parsed);
                res.writeHead(proxyRes.statusCode ?? 502, {
                  ...resHeaders,
                  'content-type': 'application/json',
                  'content-length': String(Buffer.byteLength(body)),
                });
                res.end(body);
              } catch (error) {
                res.writeHead(502);
                res.end('h2 proxy: config rewrite failed');
              }
            });
            return;
          }
          res.writeHead(proxyRes.statusCode ?? 502, resHeaders);
          if (typeof res.flushHeaders === 'function') res.flushHeaders();
          proxyRes.pipe(res);
        });
        proxyReq.on('error', (error) => {
          try {
            res.writeHead(502);
            res.end('h2 proxy: backend error: ' + String(error).slice(0, 200));
          } catch {
            // Response already started; nothing to report.
          }
        });
        req.pipe(proxyReq);
      }
    );
    return server;
  }

  function httpsText(pathname) {
    return new Promise((resolveText, reject) => {
      const request = https.get(
        origin + pathname,
        { rejectUnauthorized: false, signal: AbortSignal.timeout(5000) },
        (response) => {
          const chunks = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('end', () =>
            resolveText({
              status: response.statusCode ?? 0,
              headers: response.headers,
              text: Buffer.concat(chunks).toString('utf8'),
            })
          );
        }
      );
      request.on('error', reject);
    });
  }

  let browser;
  let responder;
  let proxy;
  try {
    await Promise.race([
      ready,
      delay(30_000, undefined, { ref: false }).then(() => {
        throw new Error('Web fixture startup timed out' + NL + stdout + stderr);
      }),
    ]);
    console.log('fixture up:', backendOrigin, 'launcher PID', child.pid);

    proxy = await startH2Proxy();
    await new Promise((resolveListen, rejectListen) => {
      proxy.once('error', rejectListen);
      proxy.listen(tlsPort, '127.0.0.1', resolveListen);
    });
    console.log('h2 front listening on', origin);

    const [status, config, index] = await Promise.all([
      httpsText('/session/status'),
      httpsText('/.well-known/lody-oss.json'),
      httpsText('/'),
    ]);
    assert.equal(status.status, 200);
    assert.match(status.headers['content-type'] ?? '', /^text\/plain\b/);
    assert.equal(status.text, 'ok');
    const oss = JSON.parse(config.text);
    assert.equal(oss.controlOrigin, origin);
    assert.equal(oss.workspace.id, workspaceId);
    assert.equal(index.text, build);
    console.log('Doctor OK', { origin, workspace: workspaceId });

    await prepare({
      convertSampleSession: helper.convertSampleSession,
      seedSessions: (sessions) => seedSessions(streamsOrigin, sessions),
    });
    responder = helper.startMachineResponder({
      baseUrl: streamsOrigin,
      workspaceId,
      machineId,
      tasksDir,
    });
    await responder.ready;
    const args =
      process.env.BG_TASKS_CHECK_SINGLE_PROCESS === '1'
        ? ['--single-process', '--no-zygote', '--disable-gpu', '--disable-software-rasterizer']
        : [];
    const launchBrowser = async () => {
      await browser?.close();
      browser = await chromium.launch({ headless: true, args, timeout: 15_000 });
      return browser;
    };
    await drive({ origin, streamsOrigin, responder, launchBrowser });
  } finally {
    await browser?.close().catch(() => {});
    responder?.stop();
    await new Promise((resolveClose) => {
      if (!proxy) return resolveClose();
      proxy.close(() => resolveClose());
    });
    await stopFixture();
    await writeFile(join(proof, 'fixture.log'), stdout + stderr);
    await rm(fixtureDir, { recursive: true, force: true });
    console.log('Cleanup OK');
  }
}

export async function blockOffsite(context, pageOrigin) {
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === pageOrigin ? route.continue() : route.abort()
  );
  await context.routeWebSocket('**/*', (socket) => {
    if (new URL(socket.url()).host === new URL(pageOrigin).host) socket.connectToServer();
    else socket.close();
  });
}

export async function capture(page, proofDir, name) {
  await page.screenshot({ path: join(proofDir, name + '.png'), fullPage: false, timeout: 10_000 });
  await writeFile(join(proofDir, name + '.aria.txt'), await page.locator('body').ariaSnapshot());
  console.log('captured', name);
}

export async function expandDisclosures(page) {
  // History and its day groups are collapsed by default; open them so every
  // task row is on screen.
  for (let pass = 0; pass < 4; pass++) {
    const closedTriggers = await page
      .locator('button[aria-expanded="false"]')
      .filter({ hasText: new RegExp('（[0-9]+）$') })
      .all();
    if (closedTriggers.length === 0) return;
    for (const trigger of closedTriggers) await trigger.click();
  }
}

export async function connectRepo(streamsOrigin) {
  const importRepo = async (name) => {
    const resolved = require.resolve(name);
    const entry = resolved.endsWith('.cjs') ? resolved.slice(0, -4) + '.js' : resolved;
    return import(pathToFileURL(entry).href);
  };
  const [{ LoroRepo }, { StreamsTransportAdapter }] = await Promise.all([
    importRepo('loro-repo'),
    importRepo('loro-repo/transport/streams'),
  ]);
  const repo = await LoroRepo.create({});
  await repo.addTransport(
    'streams',
    new StreamsTransportAdapter({
      baseUrl: streamsOrigin,
      bucketId: 'lody',
      metaStreamId: workspaceId + ':meta',
      docStreamId: (docId) => workspaceId + ':s:' + docId.slice('session-'.length),
      auth: () => undefined,
      persistence: { mode: 'ephemeral' },
    })
  );
  return repo;
}

export function toLoroContainers(value, LoroList, LoroMap) {
  if (Array.isArray(value)) {
    const list = new LoroList();
    for (const item of value) {
      if (item !== null && typeof item === 'object') {
        list.insertContainer(list.length, toLoroContainers(item, LoroList, LoroMap));
      } else {
        list.push(item);
      }
    }
    return list;
  }
  if (value !== null && typeof value === 'object') {
    const map = new LoroMap();
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue;
      if (entry === null || typeof entry !== 'object') map.set(key, entry);
      else map.setContainer(key, toLoroContainers(entry, LoroList, LoroMap));
    }
    return map;
  }
  return value;
}

export const { LoroList, LoroMap } = require('loro-crdt');

async function seedSessions(streamsOrigin, sessions) {
  const repo = await connectRepo(streamsOrigin);
  try {
    const lastMessageAt = Date.now();
    const timestamp = new Date(lastMessageAt).toISOString();
    await repo.upsertDocMeta('machine-' + machineId, {
      id: machineId,
      name: 'Sample machine',
      ownerUserId: userId,
      cliVersion: '0.0.0',
      os: 'darwin',
      sessions: sessions.map(({ id }) => id),
    });
    const docIds = [];
    for (const { id, title, history } of sessions) {
      const docId = 'session-' + id;
      docIds.push(docId);
      await repo.upsertDocMeta(docId, {
        id,
        title,
        userId,
        machineId,
        lastMessageAt,
        createdAt: timestamp,
        cliType: 'builtin',
        agentType: 'claude',
        status: { type: 'idle' },
        isPinned: false,
      });
      const lease = await repo.acquireDoc(docId);
      try {
        const { doc } = lease;
        doc.getMap('session').set('id', id);
        const historyList = doc.getList('history');
        for (const [index, entry] of history.entries()) {
          historyList.insertContainer(index, toLoroContainers(entry, LoroList, LoroMap));
        }
        doc.commit();
      } finally {
        await lease.release();
      }
    }
    const report = await repo.sync({ scope: 'full', docIds });
    assert.ok(report.ok, 'sample sessions must be published to Streams');
    console.log('Seeded', sessions.length, 'sample sessions');
  } finally {
    await repo.destroy();
  }
}
