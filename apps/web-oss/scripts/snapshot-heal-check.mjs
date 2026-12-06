import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const require = createRequire(join(root, 'packages/components/package.json'));
const { chromium, expect } = require('@playwright/test');
const { Flock } = require('@loro-dev/flock-wasm');
// streams-crdt exposes ESM-only subpaths. Resolve from its declaring workspace.
const streams = pathToFileURL(
  join(root, 'packages/components/node_modules/@loro-dev/streams-crdt/dist/')
);
const { StreamsCrdt, createFlockAdapter } = await import(new URL('flock.js', streams).href);
const { compress, decompress } = await import(new URL('zstd.js', streams).href);

const [distArg, proofArg] = process.argv.slice(2);
assert.ok(distArg && proofArg, 'Usage: snapshot-heal-check.mjs DIST PROOF');
const dist = resolve(distArg);
const proof = resolve(proofArg);
const build = await readFile(join(dist, 'index.html'), 'utf8');
const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
  cwd: root,
  encoding: 'utf8',
}).trim();
assert.ok(build.includes(`name="lody-commit" content="${commit}"`), 'Build must match HEAD');
await mkdir(proof, { recursive: true });
const board = join(proof, 'board.json');
await writeFile(board, JSON.stringify({ wfBoard: { at: 0, cards: [], holds: [] } }));

const metaPath = '/ds/lody/lw_local:meta';
const contentType = { 'content-type': 'application/octet-stream' };
const deadline = AbortSignal.timeout(155_000);
const log = [];
let browser;
let launcher;
let launcherClosed;
let page;
let writerJob;
let origin;
const writerStop = new AbortController();
const hardStop = setTimeout(() => {
  launcher?.kill('SIGTERM');
  console.error('Snapshot check exceeded total timeout');
  process.exit(1);
}, 170_000);

function record(event, fields = {}) {
  const entry = { event, ...fields };
  log.push(entry);
  console.log(JSON.stringify(entry));
}

async function request(path, init) {
  return fetch(origin + path, {
    ...init,
    redirect: 'error',
    signal: AbortSignal.any([deadline, AbortSignal.timeout(10_000)]),
  });
}

async function head() {
  const response = await request(metaPath, { method: 'HEAD' });
  assert.ok(response.ok, `meta HEAD returned ${response.status}`);
  const tail = response.headers.get('stream-next-offset');
  const snapshot = response.headers.get('stream-snapshot-offset') ?? '-1';
  assert.match(tail, /^\d+$/);
  assert.match(snapshot, /^(?:-1|\d+)$/);
  return { tail, snapshot, gap: Number(tail) - Math.max(0, Number(snapshot)) };
}

async function putSnapshot(offset, bytes) {
  const response = await request(`${metaPath}/snapshot/${offset}`, {
    method: 'PUT',
    headers: contentType,
    body: bytes,
  });
  await response.body?.cancel();
  return response.status;
}

function makeTransport(flock) {
  return new StreamsCrdt({
    streamUrl: origin + metaPath,
    adapter: createFlockAdapter(flock),
    createStreamIfMissing: false,
    snapshotCodec: {
      compress,
      decompress: (bytes) => (bytes[0] === 0x28 ? decompress(bytes) : bytes),
    },
  });
}

async function stopFixture() {
  if (!launcher) return;
  launcher.kill('SIGTERM');
  await launcherClosed;
  if (origin) {
    await assert.rejects(fetch(origin, { signal: AbortSignal.timeout(3000) }));
    record('Cleanup OK', { origin });
  }
}

async function startFixture() {
  // A minimal environment prevents the launcher from inheriting an existing Streams URL.
  launcher = spawn('bash', ['scripts/dev-mobile-full.sh'], {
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
  launcherClosed = once(launcher, 'close');
  let output = '';
  launcher.stderr.setEncoding('utf8').on('data', (chunk) => {
    output += chunk;
  });
  const ready = new Promise((resolveOrigin) => {
    launcher.stdout.setEncoding('utf8').on('data', (chunk) => {
      output += chunk;
      const match = /^mobile full entry: (http:\/\/127\.0\.0\.1:\d+)\r?$/m.exec(output);
      if (match) resolveOrigin(match[1]);
    });
  });
  try {
    origin = await Promise.race([
      ready,
      launcherClosed.then(([code, signal]) => {
        throw new Error(`Fixture exited (${code ?? signal})`);
      }),
      delay(25_000, undefined, { ref: false }).then(() => {
        throw new Error('Fixture startup timed out');
      }),
    ]);
    const [status, config, index] = await Promise.all([
      request('/session/status'),
      request('/.well-known/lody-oss.json'),
      request('/'),
    ]);
    assert.equal(launcher.exitCode, null);
    assert.ok(launcher.kill(0));
    assert.equal(status.status, 200);
    assert.match(status.headers.get('content-type'), /^text\/plain/);
    assert.equal(await status.text(), 'ok');
    const manifest = await config.json();
    assert.equal(manifest.controlOrigin, origin);
    assert.equal(manifest.workspace.id, 'lw_local');
    assert.equal(manifest.user.id, 'local:owner');
    assert.equal(await index.text(), build);
    record('Doctor OK', { commit, origin, pid: launcher.pid });
  } finally {
    await writeFile(join(proof, 'launcher.log'), output);
  }
}

async function newContext() {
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

async function openHome(target) {
  await target.goto(origin, { waitUntil: 'commit', timeout: 15_000 });
  const home = target.locator('[data-home-glance-row], [data-home-glance-empty]').first();
  await expect(home).toBeVisible({ timeout: 25_000 });
  await expect(home).toBeInViewport();
}

function isMetaRequest(url, suffix) {
  const path = decodeURIComponent(new URL(url).pathname);
  return suffix === '/snapshot/' ? path.startsWith(metaPath + suffix) : path === metaPath + suffix;
}

async function waitForSnapshot(minimumOffset) {
  const stopAt = Date.now() + 95_000;
  do {
    const current = await head();
    if (Number(current.snapshot) >= Number(minimumOffset) && current.gap < 128 * 1024) {
      return current;
    }
    await delay(1000, undefined, { signal: deadline });
  } while (Date.now() < stopAt);
  throw new Error(
    `Snapshot did not reach the seeded tail with the external writer active: ${JSON.stringify(await head())}`
  );
}

try {
  await startFixture();
  const writer = new Flock('synthetic-meta-writer');
  const writerTransport = makeTransport(writer);
  const create = await writerTransport.createStream();
  assert.ok(create.ok, JSON.stringify(create));

  async function append() {
    const result = await writerTransport.appendWriteOnly();
    assert.ok(result.ok && result.value.appended, JSON.stringify(result));
  }

  const stablePayload = randomBytes(256 * 1024).toString('base64');
  writer.put(['verify', 'stable'], stablePayload);
  writer.put(['verify', 'deleted'], 'remove me');
  await append();
  const original = await head();
  const originalSnapshot = writer.exportFile();
  assert.equal(await putSnapshot(original.tail, originalSnapshot), 204);

  writer.put(['verify', 'overwritten'], 'initial value');
  for (let i = 0; i < 7; i++) {
    writer.set(['verify', 'overwritten'], String(i).repeat(1024 * 1024));
    await append();
  }
  writer.set(['verify', 'overwritten'], 'final value');
  writer.delete(['verify', 'deleted']);
  writer.put(['verify', 'live', 0], 'tick 0');
  await append();
  const before = await head();
  assert.ok(before.gap > 6 * 1024 * 1024, JSON.stringify(before));
  record('Seeded backlog', before);

  let writingError;
  let ticks = 0;
  writerJob = (async () => {
    while (!writerStop.signal.aborted) {
      await delay(5000, undefined, { signal: writerStop.signal });
      const nextTick = ticks + 1;
      writer.put(['verify', 'live', nextTick], `tick ${nextTick}`);
      await append();
      ticks = nextTick;
    }
  })()
    .catch((error) => {
      if (error.name !== 'AbortError') writingError = error;
    })
    .finally(() => writerTransport.close());

  const args =
    process.env.VERIFY_LODY_SINGLE_PROCESS === '1'
      ? ['--single-process', '--no-zygote', '--disable-gpu', '--disable-software-rasterizer']
      : [];
  browser = await chromium.launch({ headless: true, args, timeout: 15_000 });
  const context = await newContext();
  const attempts = [];
  let checks = 0;
  context.on('request', (req) => {
    if (req.method() === 'HEAD' && isMetaRequest(req.url(), '')) checks++;
  });
  await context.route('**/snapshot/*', async (route) => {
    const req = route.request();
    if (req.method() !== 'PUT' || !isMetaRequest(req.url(), '/snapshot/')) {
      return route.fallback();
    }
    const offset = new URL(req.url()).pathname.split('/').at(-1);
    const attempt = { offset, at: Date.now(), fault: ['offline', '502'][attempts.length] };
    attempts.push(attempt);
    record('Browser snapshot PUT', attempt);
    if (attempt.fault === 'offline') {
      await route.abort('internetdisconnected');
    } else if (attempt.fault === '502') {
      await route.fulfill({ status: 502, body: 'Synthetic gateway failure' });
    } else {
      // Force a real external append after capture and before the PUT reaches Streams.
      const tickAtCapture = ticks;
      await expect.poll(() => ticks, { timeout: 10_000 }).toBeGreaterThan(tickAtCapture);
      await route.fallback();
    }
  });

  page = await context.newPage();
  const openedAt = Date.now();
  await openHome(page);
  await page.screenshot({ path: join(proof, 'home.png'), timeout: 5000 });
  await writeFile(join(proof, 'home.aria.txt'), await page.locator('body').ariaSnapshot());
  const healed = await waitForSnapshot(before.tail);
  assert.ifError(writingError);
  assert.ok(
    ticks >= 2 && Number(healed.tail) > Number(before.tail),
    'External writes must overlap healing'
  );
  assert.equal(attempts.length, 3, 'Expected a network failure, a 502, and a successful retry');
  const firstDelay = attempts[1].at - attempts[0].at;
  const secondDelay = attempts[2].at - attempts[1].at;
  assert.ok(firstDelay >= 4_500 && secondDelay >= 9_000, 'Snapshot retries must back off');
  assert.equal(attempts[2].offset, healed.snapshot);
  record('Snapshot advanced', { ...healed, elapsedMs: Date.now() - openedAt, ticks });

  const peerPage = await context.newPage();
  await openHome(peerPage);
  const fresh = await newContext();
  const freshPage = await fresh.newPage();
  const download = freshPage.waitForResponse(
    (response) =>
      response.ok() &&
      response.request().method() === 'GET' &&
      isMetaRequest(response.url(), '/bootstrap'),
    { timeout: 30_000 }
  );
  const [, bootstrap] = await Promise.all([openHome(freshPage), download]);
  const snapshotResponse = await request(`${metaPath}/snapshot/${healed.snapshot}`);
  assert.ok(snapshotResponse.ok);
  const [bootstrapBytes, snapshotBytes] = await Promise.all([
    bootstrap.body().then((body) => body.length),
    snapshotResponse.arrayBuffer().then((body) => body.byteLength),
  ]);
  assert.ok(bootstrapBytes >= snapshotBytes && bootstrapBytes < 1.5 * snapshotBytes);
  assert.equal((await bootstrap.allHeaders())['stream-snapshot-offset'], healed.snapshot);
  record('Fresh browser bootstrap', { bootstrapBytes, snapshotBytes });

  // Observe periodic HEADs while both original pages and the writer stay online.
  const checksAfterHeal = checks;
  await expect
    .poll(() => checks, { timeout: 35_000, intervals: [1000] })
    .toBeGreaterThan(checksAfterHeal + 1);
  assert.equal(attempts.length, 3, 'Online pages must not re-upload the healed backlog');
  record('Periodic checks skipped the healed backlog', { checks });

  await browser.close();
  browser = undefined;

  writerStop.abort();
  await writerJob;
  assert.ifError(writingError);
  const expected = writer.exportJson().entries;
  async function verifyReplay() {
    const replica = new Flock('synthetic-meta-reader');
    const transport = makeTransport(replica);
    try {
      const result = await transport.catchup();
      assert.ok(result.ok, JSON.stringify(result));
      const current = await head();
      assert.equal(result.value.cursor.nextOffset, current.tail);
      assert.deepEqual(replica.exportJson().entries, expected, 'Replayed metadata and tombstones');
      return current;
    } finally {
      await transport.close();
    }
  }
  await verifyReplay();
  // 0.6.0 accepts same-offset replacement and even rollback. A delayed old
  // checkpoint must still reconstruct every record appended after it.
  assert.equal(await putSnapshot(original.tail, originalSnapshot), 204);
  assert.equal((await verifyReplay()).snapshot, original.tail);
  assert.equal(await putSnapshot(original.tail, originalSnapshot), 204);
  await verifyReplay();
  record('Data replay OK after current, stale, and duplicate snapshots', { ticks });
} catch (error) {
  record('FAIL', { message: error.message });
  await page?.screenshot({ path: join(proof, 'failure.png'), timeout: 3000 }).catch(() => {});
  throw error;
} finally {
  writerStop.abort();
  try {
    await browser?.close();
    await writerJob;
  } finally {
    try {
      await stopFixture();
    } finally {
      clearTimeout(hardStop);
      await writeFile(join(proof, 'snapshot-heal.json'), JSON.stringify(log, null, 2));
    }
  }
}
