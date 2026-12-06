import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { createRequire } from 'node:module';
import { pipeline } from 'node:stream';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '../../..');
const require = createRequire(join(root, 'packages/components/package.json'));
const { chromium } = require('@playwright/test');
const workspace = 'lw_local';
const metaPath = '/ds/lody/lw_local%3Ameta';
const bytesPerSecond = 190_000;
const finalCardTitle = 'Final meta row';
const [distArg, proofArg] = process.argv.slice(2);
assert.ok(distArg && proofArg, 'Usage: first-sync-slow-check.mjs DIST PROOF');
const dist = resolve(distArg);
const proof = resolve(proofArg);
const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
  cwd: root,
  encoding: 'utf8',
}).trim();
const build = await readFile(join(dist, 'index.html'), 'utf8');
assert.ok(
  build.includes(`name="lody-commit" content="${commit}"`),
  'Build must match current HEAD'
);
await mkdir(proof, { recursive: true });
const fixture = await mkdtemp(join(proof, '.fixture-'));
const board = join(fixture, 'board.json');
await writeFile(board, JSON.stringify({ wfBoard: { at: 0, cards: [], holds: [] } }));

async function localFetch(origin, path, init) {
  const response = await fetch(origin + path, {
    ...init,
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  assert.ok(response.ok, `${init?.method ?? 'GET'} ${path} returned ${response.status}`);
  return response;
}

async function seed(origin) {
  const { LoroRepo } = await import(
    pathToFileURL(require.resolve('loro-repo').replace(/\.cjs$/, '.js'))
  );
  const repo = await LoroRepo.create({});
  try {
    const write = async (path, method, body) => {
      const res = await localFetch(origin, path, {
        method,
        body,
        headers: { 'content-type': 'application/octet-stream' },
      });
      await res.body?.cancel();
      return res.headers.get('stream-next-offset');
    };
    const flock = repo.getMeta();
    await write(metaPath, 'PUT');
    const padding = randomBytes(2_200_000).toString('base64');
    flock.set(['synthetic-snapshot'], padding);
    const first = Buffer.from(JSON.stringify(flock.exportJson()));
    const framed = Buffer.allocUnsafe(first.length + 4);
    framed.writeUInt32BE(first.length);
    first.copy(framed, 4);
    const snapshotOffset = await write(metaPath, 'POST', framed);
    assert.ok(snapshotOffset, 'append exposes the snapshot offset');
    await write(
      `${metaPath}/snapshot/${encodeURIComponent(snapshotOffset)}`,
      'PUT',
      flock.exportFile()
    );
    for (let i = 0; i < 246; i++) {
      const version = flock.version();
      const length = i % 60 === 0 ? 300_000 : 77_000;
      flock.set(['synthetic-update'], randomBytes(length).toString('base64'));
      if (i === 245) {
        const id = '00000000-0000-4000-8000-000000000010';
        await repo.upsertDocMeta(`machine-${id}`, {
          id,
          name: 'Synthetic machine',
          os: 'darwin',
          cliVersion: '0.0.0',
          ownerUserId: 'local:owner',
          sessions: [],
          wfBoard: {
            at: Date.now(),
            holds: [],
            cards: [
              {
                card: 'verify-final-update',
                project: 'verify',
                title: finalCardTitle,
                updatedAt: Math.floor(Date.now() / 1000),
                tone: 'run',
                status: 'running',
              },
            ],
          },
        });
      }
      const update = Buffer.from(JSON.stringify(flock.exportJson(version)));
      const chunk = Buffer.allocUnsafe(update.length + 4);
      chunk.writeUInt32BE(update.length);
      update.copy(chunk, 4);
      await write(metaPath, 'POST', chunk);
    }
    const bootstrap = await localFetch(origin, `${metaPath}/bootstrap`);
    assert.match(bootstrap.headers.get('content-type'), /^multipart\/mixed/);
    const body = Buffer.from(await bootstrap.arrayBuffer());
    assert.ok(
      body.length >= 28_000_000 && body.length <= 33_000_000,
      `expected ~30 MB bootstrap, got ${body.length}`
    );
    console.log('Seeded multipart bootstrap', {
      bytes: body.length,
      increments: 246,
      bytesPerSecond,
      snapshotOffset,
    });
    return { body, headers: bootstrap.headers, snapshotOffset };
  } finally {
    await repo.destroy();
  }
}

const child = spawn('bash', ['scripts/dev-mobile-full.sh'], {
  cwd: root,
  env: {
    PATH: process.env.PATH,
    LODY_BOARD_JSON: board,
    LODY_DEV_ATTACH_CLIENT: '1',
    LODY_DEV_DIST_DIR: dist,
    LODY_DEV_LORO_BIN: join(root, 'packages/loro-streams-rpc/node_modules/.bin/loro'),
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const closed = once(child, 'close');
child.stderr.pipe(process.stderr);
let stdout = '';
const ready = new Promise((resolveOrigin) => {
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk;
    const origin = /^mobile full entry: (http:\/\/127\.0\.0\.1:\d+)\r?\n/m.exec(stdout)?.[1];
    if (origin) resolveOrigin(origin);
  });
});
let browser;
let page;
let origin;
let launcherOrigin;
let proxy;
const log = [];
const capture = async (name) => {
  await page.screenshot({ path: join(proof, `${name}.png`), timeout: 5_000 });
  await writeFile(
    join(proof, `${name}.aria.txt`),
    await page.locator('body').ariaSnapshot({ timeout: 5_000 })
  );
};
const watchdog = setTimeout(() => {
  console.error('Slow first-sync check exceeded eight minutes');
  child.kill('SIGTERM');
  proxy?.closeAllConnections();
  void browser?.close();
  process.exitCode = 1;
  setTimeout(() => process.exit(1), 10_000).unref();
}, 480_000);
try {
  launcherOrigin = await Promise.race([
    ready,
    closed.then(([code, signal]) => {
      throw new Error(`Fixture exited (${code ?? signal})\n${stdout}`);
    }),
    delay(30_000, undefined, { ref: false }).then(() => {
      throw new Error(`Fixture startup timed out\n${stdout}`);
    }),
  ]);
  console.log(stdout.trim());
  const bootstrap = await seed(launcherOrigin);
  const headers = Object.fromEntries(bootstrap.headers);
  delete headers['transfer-encoding'];
  delete headers['content-encoding'];
  headers['content-length'] = bootstrap.body.length;
  // Drain the synthetic SQLite bootstrap at LAN speed before the phone test.
  // Its iterator holds a SQLite read open and would otherwise block other lanes
  // throughout the slow transfer. CDP throttles the complete browser connection.
  let cutBootstrap = false;
  let cutResponse;
  let bootstrapRequests = 0;
  const readOffsets = [];
  proxy = createServer((req, res) => {
    const url = new URL(req.url, origin);
    if (url.pathname === '/.well-known/lody-board.json') {
      res.writeHead(404).end();
      return;
    }
    if (url.pathname === '/.well-known/lody-oss.json') {
      void localFetch(launcherOrigin, url.pathname)
        .then((reply) => reply.json())
        .then((configuration) => {
          assert.equal(configuration.controlOrigin, launcherOrigin);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ...configuration, controlOrigin: origin }));
        })
        .catch(() => res.writeHead(502).end());
      return;
    }
    if (
      req.method === 'GET' &&
      decodeURIComponent(url.pathname) === `/ds/lody/${workspace}:meta/bootstrap`
    ) {
      bootstrapRequests++;
      res.writeHead(200, headers);
      if (cutBootstrap) {
        cutBootstrap = false;
        const socket = res.socket;
        res.write(bootstrap.body.subarray(0, 4_000_000));
        cutResponse = () => socket?.end();
      } else {
        res.end(bootstrap.body);
      }
      return;
    }
    if (
      req.method === 'GET' &&
      decodeURIComponent(url.pathname) === `/ds/lody/${workspace}:meta` &&
      url.searchParams.has('offset') &&
      !url.searchParams.has('live')
    ) {
      readOffsets.push(url.searchParams.get('offset'));
    }
    const upstream = request(
      launcherOrigin + url.pathname + url.search,
      {
        method: req.method,
        headers: { ...req.headers, host: new URL(launcherOrigin).host },
      },
      (response) => {
        res.writeHead(response.statusCode ?? 502, response.headers);
        pipeline(response, res, () => {});
      }
    );
    upstream.on('error', () => res.destroy());
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  origin = `http://127.0.0.1:${proxy.address().port}`;
  const [status, config, html] = await Promise.all(
    ['/session/status', '/.well-known/lody-oss.json', '/'].map((path) => localFetch(origin, path))
  );
  assert.equal(child.exitCode, null);
  assert.ok(child.kill(0));
  assert.match(status.headers.get('content-type'), /^text\/plain/);
  assert.equal(await status.text(), 'ok');
  const configuration = await config.json();
  assert.equal(configuration.controlOrigin, origin);
  assert.equal(configuration.workspace.id, workspace);
  assert.equal(configuration.user.id, 'local:owner');
  assert.equal(await html.text(), build);
  console.log('Doctor OK', { origin, pid: child.pid, commit, workspace });

  browser = await chromium.launch({
    headless: true,
    timeout: 15_000,
    args:
      process.env.VERIFY_LODY_SINGLE_PROCESS === '1'
        ? ['--single-process', '--no-zygote', '--disable-gpu', '--disable-software-rasterizer']
        : [],
  });
  async function createContext() {
    const context = await browser.newContext({
      locale: 'zh-CN',
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      serviceWorkers: 'block',
    });
    await context.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
    );
    await context.routeWebSocket('**/*', (socket) => {
      if (new URL(socket.url()).host === new URL(origin).host) socket.connectToServer();
      else socket.close();
    });
    return context;
  }
  const context = await createContext();
  async function openPage(context) {
    const opened = await context.newPage();
    opened.on('console', (message) => {
      if (message.type() === 'error' || message.type() === 'warning') log.push(message.text());
    });
    opened.on('pageerror', (error) => log.push(String(error)));
    return opened;
  }
  page = await openPage(context);
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 100,
    downloadThroughput: bytesPerSecond,
    uploadThroughput: bytesPerSecond,
  });
  const transfers = new Map();
  cdp.on('Network.requestWillBeSent', ({ requestId, request, timestamp }) => {
    if (
      decodeURIComponent(new URL(request.url).pathname) === `/ds/lody/${workspace}:meta/bootstrap`
    ) {
      transfers.set(requestId, { started: timestamp, bytes: 0 });
    }
  });
  cdp.on('Network.dataReceived', ({ requestId, dataLength, timestamp }) => {
    const transfer = transfers.get(requestId);
    if (transfer && dataLength > 0) {
      transfer.bytes += dataLength;
      transfer.lastByteAt = timestamp;
    }
  });
  cdp.on('Network.loadingFailed', ({ requestId, errorText }) => {
    const transfer = transfers.get(requestId);
    if (transfer) transfer.error = errorText;
  });
  cdp.on('Network.loadingFinished', ({ requestId, timestamp }) => {
    const transfer = transfers.get(requestId);
    if (transfer) transfer.seconds = timestamp - transfer.started;
  });

  await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  const home = page.locator('[data-home-glance-row], [data-home-glance-empty]').first();
  const progress = page.locator('[data-home-feed] [data-meta-sync-bytes]');
  const progressBytes = async () => {
    if (!(await progress.isVisible())) return 0;
    const bytes = Number(await progress.getAttribute('data-meta-sync-bytes'));
    assert.ok((await progress.innerText()).trim(), 'the byte count must have visible text');
    return bytes;
  };
  const deadline = Date.now() + 250_000;
  let early;
  let after120;
  let startedAt;
  while (!(await home.isVisible())) {
    assert.ok(Date.now() < deadline, 'Home did not become visible within 250 seconds');
    const [first] = transfers.values();
    if (first) {
      startedAt ??= Date.now();
      const elapsed = (Date.now() - startedAt) / 1000;
      assert.equal(
        transfers.size,
        1,
        `Slow but active bootstrap restarted: ${JSON.stringify([...transfers.values()])}`
      );
      assert.ok(
        !first.error ||
          (first.error === 'net::ERR_ABORTED' && first.bytes === bootstrap.body.length),
        `Slow but active bootstrap was aborted after ${first.bytes} bytes: ${first.error}`
      );
      assert.ok(
        !log.some((line) => line.includes('join first sync failed') && line.includes(metaPath)),
        'Meta join failed while bytes were arriving'
      );
      const shown = await progressBytes();
      if (!early && elapsed >= 30) {
        early = shown;
        if (shown) await capture('progress-early');
      }
      if (after120 === undefined && elapsed >= 125) {
        after120 = shown;
        assert.ok(
          early > 0 && shown > early,
          `Expected visible byte count to rise across 120s, got ${early ?? 0} → ${shown}`
        );
        await capture('progress-after-120s');
      }
    }
    await delay(500);
  }
  const [first] = transfers.values();
  assert.equal(transfers.size, 1, 'Expected one bootstrap request through home');
  assert.equal(first.bytes, bootstrap.body.length, 'The browser must receive the entire bootstrap');
  const transferSeconds = first.lastByteAt - first.started;
  assert.ok(transferSeconds > 120, `Last body byte arrived after ${transferSeconds}s`);
  assert.ok(after120 > early && early > 0, 'Expected two increasing visible byte counts');
  const finalCard = () =>
    page.locator('[data-home-glance-row="run"]').innerText({ timeout: 5_000 });
  assert.match(await finalCard(), new RegExp(finalCardTitle));
  await capture('home');
  console.log('Slow first sync OK', {
    bytes: first.bytes,
    transferSeconds,
    early,
    after120,
    home: await finalCard(),
  });

  await context.close();
  const beforeDrop = bootstrapRequests;
  const offsetCount = readOffsets.length;
  cutBootstrap = true;
  const retryContext = await createContext();
  page = await openPage(retryContext);
  await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  const downloadedBeforeCut = await page.waitForFunction(
    () => {
      const bytes = Number(
        document.querySelector('[data-meta-sync-bytes]')?.getAttribute('data-meta-sync-bytes')
      );
      return bytes >= 3_500_000 && bytes;
    },
    undefined,
    { timeout: 15_000 }
  );
  assert.ok(cutResponse, 'The proxy must have a paused bootstrap response to cut');
  console.log(
    'Cutting the bootstrap after visible progress',
    await downloadedBeforeCut.jsonValue()
  );
  cutResponse();
  const recovered = page.locator('[data-home-glance-row], [data-home-glance-empty]').first();
  await recovered.waitFor({ state: 'visible', timeout: 45_000 });
  assert.match(await finalCard(), new RegExp(finalCardTitle));
  assert.equal(bootstrapRequests - beforeDrop, 1, 'Recovery must reuse the complete snapshot');
  assert.equal(
    readOffsets[offsetCount],
    bootstrap.snapshotOffset,
    'Recovery must read after the saved snapshot'
  );
  await capture('home-after-drop');
  console.log('Interrupted bootstrap recovery OK', {
    remoteBootstrapRequests: 1,
    resumedAt: readOffsets[offsetCount],
  });
  const beforeWarm = bootstrapRequests;
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 });
  await recovered.waitFor({ state: 'visible', timeout: 15_000 });
  assert.match(await finalCard(), new RegExp(finalCardTitle));
  assert.equal(bootstrapRequests, beforeWarm, 'Warm reload must use its persisted metadata cursor');
  console.log('Warm reload OK', { bootstrapRequests: 0 });
  await retryContext.close();
} catch (error) {
  if (page) await capture('failure').catch((captureError) => console.error(captureError));
  throw error;
} finally {
  await writeFile(join(proof, 'browser.log'), log.join('\n') + '\n');
  await browser?.close();
  if (proxy) {
    proxy.closeAllConnections();
    await new Promise((resolveClose) => proxy.close(resolveClose));
  }
  child.kill('SIGTERM');
  await closed;
  await rm(fixture, { recursive: true, force: true });
  for (const stoppedOrigin of [origin, launcherOrigin]) {
    if (stoppedOrigin) {
      await assert.rejects(fetch(stoppedOrigin, { signal: AbortSignal.timeout(3_000) }), TypeError);
    }
  }
  clearTimeout(watchdog);
  console.log('Cleanup OK');
}
