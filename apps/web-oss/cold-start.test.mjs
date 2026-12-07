import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import {
  assertColdStartSessionSubscription,
  measureColdStartFixture,
} from './cold-start-session-browser.mjs';
import { assertPartialEntryRecovery, webKitExecutable } from './cold-start-webkit-browser.mjs';

const dist = process.env.LODY_COLD_START_DIST ?? fileURLToPath(new URL('./dist', import.meta.url));
const html = await readFile(resolve(dist, 'index.html'), 'utf8');
const inline = html.match(/<script type="module">([\s\S]*?)<\/script>/)?.[1];
const entry = inline?.match(/import\(["'](\/assets\/[^"']+\.js)["']\)/)?.[1];
const entryBudget = 2.5 * 1024 * 1024;
const transferBudget = 3_800_000;
const bootTemplate = html.match(/<template id="boot-assets">([\s\S]*?)<\/template>/)?.[1];
const bootAssets = Array.from(
  (bootTemplate ?? '').matchAll(/<link\b[^>]*href="([^"]+)"[^>]*\bdata-lody-boot\b/g),
  ([, url]) => url
);

test('startup JavaScript stays in budget and avoids the diagram runtime', async (context) => {
  assert.ok(entry, 'inline boot must import an application entry');
  const pending = [entry];
  const loaded = new Set();
  let size = 0;
  while (pending.length) {
    const path = pending.pop();
    if (loaded.has(path)) continue;
    loaded.add(path);
    const code = await readFile(resolve(dist, '.' + path), 'utf8');
    size += Buffer.byteLength(code);
    assert.doesNotMatch(path, /\/mermaid(?:-deps)?-/i);
    assert.doesNotMatch(code, /mermaidAPI|\.mermaidTooltip|UnknownDiagramError/);
    for (const [, file] of code.matchAll(/(?:\bfrom\s*|\bimport\s*)["']\.\/([^"']+\.js)["']/g)) {
      pending.push('/assets/' + file);
    }
  }
  context.diagnostic(`startup JavaScript: ${size} B (budget ${entryBudget} B)`);
  assert.ok(size <= entryBudget, `startup JavaScript is ${size} B (budget ${entryBudget} B)`);
});

test('HTML declares each primary WASM with the entry and authorizes its inline bootstrap', async () => {
  assert.ok(inline && entry && bootTemplate);
  assert.doesNotMatch(html.replace(bootTemplate, ''), /<link\b[^>]*\bdata-lody-boot\b/);
  const links = bootTemplate.match(/<link\b[^>]*\brel="preload"[^>]*>/g) ?? [];
  assert.ok(
    links.some((link) => link.includes(`href="${entry}"`)),
    'missing entry preload'
  );
  const assets = await readdir(resolve(dist, 'assets'));
  for (const wasm of ['loro_wasm_bg', 'flock_wasm_bg']) {
    const file = assets.find((name) => name.startsWith(wasm + '-') && name.endsWith('.wasm'));
    assert.ok(file, `missing ${wasm} artifact`);
    assert.ok(
      links.some((link) => link.includes(`href="/assets/${file}"`)),
      `missing ${wasm} preload`
    );
  }
  const csp = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/)?.[1];
  assert.ok(csp?.includes(`'sha256-${createHash('sha256').update(inline).digest('base64')}'`));
});

test('release smoke finds real assets and the deferred recovery map ships with its CSP hash', async (context) => {
  // Mirror the release smoke's asset selection, including its extension prefix match.
  const references = new Set(html.match(/assets\/[A-Za-z0-9_.-]+\.(?:js|css)/g));
  assert.ok(references.size > 0, 'release smoke must find asset references');
  for (const path of references) {
    assert.ok(existsSync(resolve(dist, path)), `release smoke would get 404 for ${path}`);
  }

  const recoveryPath = bootTemplate?.match(/data-deferred-recovery="\/([^"]+)"/)?.[1];
  assert.ok(recoveryPath, 'missing deferred recovery map');
  const map = await readFile(resolve(dist, recoveryPath));
  const compressed = await readFile(resolve(dist, recoveryPath + '.gz'));
  assert.deepEqual(gunzipSync(compressed), map);
  assert.ok(Object.keys(JSON.parse(map.toString()).imports).length > 0);
  const csp = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/)?.[1];
  assert.ok(csp?.includes(`'sha256-${createHash('sha256').update(map).digest('base64')}'`));
  context.diagnostic(
    `${references.size} release smoke assets and the recovery map ${recoveryPath} exist`
  );
});

test('preloaded assets fit the release transfer budget with deployable gzip sidecars', async (context) => {
  assert.ok(bootAssets.includes(entry));
  assert.ok(
    bootAssets.some((url) => url.endsWith('.css')),
    'missing startup CSS'
  );
  assert.equal(bootAssets.filter((url) => url.endsWith('.wasm')).length, 2);
  let transferred = 0;
  for (const url of bootAssets) {
    const path = resolve(dist, '.' + url);
    const asset = await readFile(path);
    const gzip = await readFile(`${path}.gz`);
    assert.ok(gunzipSync(gzip).equals(asset), `stale gzip sidecar for ${url}`);
    transferred += gzip.length;
    context.diagnostic(`${url}: ${gzip.length} B gzip (${asset.length} B raw)`);
  }
  context.diagnostic(`preloaded gzip: ${transferred} B (budget ${transferBudget} B)`);
  assert.ok(transferred <= transferBudget);
});

test('a new device opens the hosted workspace and reads session history on click', async (context) => {
  const scratch = process.env.FLOW_SCRATCH;
  const {
    configRequestedBeforeEntry,
    homeRequests,
    sidebarRequests,
    streamResponses,
    visibleHistory,
  } = await assertColdStartSessionSubscription({
    dist,
    bootAssets,
    entry,
    screenshot: scratch && resolve(scratch, 'cold-hosted-workspace.png'),
  });
  context.diagnostic(
    `config requested before app entry: ${configRequestedBeforeEntry}; session requests on home: ${homeRequests}, sidebar: ${sidebarRequests}; ` +
      `opened stream responses ${JSON.stringify(streamResponses)}; visible history: ${visibleHistory}`
  );
});

test('cold phone home fits the time, transfer and request budgets before opening any editor', async (t) => {
  const scratch = process.env.FLOW_SCRATCH;
  const { code, result } = await measureColdStartFixture({
    dist,
    screenshot: scratch && resolve(scratch, 'cold-home-budget.png'),
  });
  const { transfers, ...summary } = result;
  t.diagnostic(JSON.stringify(summary));
  if (scratch) {
    await writeFile(
      resolve(scratch, 'home-transfer-budget.json'),
      JSON.stringify(result, null, 2) + '\n'
    );
  }
  assert.equal(code, 0, 'the cold browser release check must pass');
  assert.equal(result.home, 'task-rows');
  const board = transfers.filter(({ path }) => path === '/.well-known/lody-board.json');
  assert.equal(board.length, 1, 'home only requests the board once');
  assert.equal(board[0].status, 200);
  const primary = transfers.filter(
    ({ path, bytes }) =>
      bytes > 0 && (path === entry || /\/(?:loro|flock)_wasm_bg-.*\.wasm$/.test(path))
  );
  assert.equal(primary.length, 3);
  assert.ok(primary.every(({ status, encoding }) => status === 200 && encoding === 'gzip'));
  const firstFinish = Math.min(...primary.map(({ endMs }) => endMs));
  assert.ok(
    Math.max(...primary.map(({ startMs }) => startMs), board[0].startMs) < firstFinish,
    'board, entry and both WASM downloads must overlap'
  );
});

test('the entry retry bypasses a URL that stays unusable after a mid-download reset', async (t) => {
  const scratch = process.env.FLOW_SCRATCH;
  t.diagnostic(
    JSON.stringify(
      await assertPartialEntryRecovery({
        dist,
        log: scratch && resolve(scratch, 'cached-entry-rst.jsonl'),
        emulateCachedFailure: true,
      })
    )
  );
});

test(
  'WebKit reaches home after an entry download is reset midway',
  {
    skip:
      !existsSync(webKitExecutable) && process.env.LODY_REQUIRE_WEBKIT !== '1'
        ? 'Playwright WebKit is not installed'
        : false,
  },
  async (t) => {
    const scratch = process.env.FLOW_SCRATCH;
    t.diagnostic(
      JSON.stringify(
        await assertPartialEntryRecovery({
          dist,
          log: scratch && resolve(scratch, 'webkit-entry-rst.jsonl'),
        })
      )
    );
  }
);

test('inline watchdog allows 60 seconds of progress and fails after 20 seconds idle', async (t) => {
  const wasmAssets = bootAssets.filter((url) => url.endsWith('.wasm'));
  const [pendingWasm, otherWasm] = wasmAssets;
  assert.ok(pendingWasm && otherWasm);
  const pendingBytes = await readFile(resolve(dist, '.' + pendingWasm));
  const chunkSize = Math.min(8_192, Math.floor(pendingBytes.length / 8));
  assert.ok(chunkSize > 0, 'WASM must have bytes for seven progress updates');
  const initialBytes = (await readFile(resolve(dist, '.' + otherWasm))).length;

  const require = createRequire(new URL('../../packages/components/package.json', import.meta.url));
  const { chromium, expect } = require('@playwright/test');
  const browser = await chromium.launch({ headless: true });
  const transfers = new Set();
  let sent = 0;
  const server = createServer(async (req, res) => {
    if (req.url === '/session/status') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
    } else if (req.url === pendingWasm) {
      res
        .writeHead(200, {
          'content-type': 'application/wasm',
          'content-length': pendingBytes.length,
          'x-content-type-options': 'nosniff',
        })
        .flushHeaders();
      transfers.add(res);
      res.once('close', () => transfers.delete(res));
      if (sent > 0) res.write(pendingBytes.subarray(0, sent));
    } else if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html' }).end(html);
    } else if (req.url?.startsWith('/assets/')) {
      const type = req.url.endsWith('.wasm')
        ? 'application/wasm'
        : req.url.endsWith('.css')
          ? 'text/css'
          : 'text/javascript';
      try {
        const asset = await readFile(resolve(dist, '.' + req.url));
        res.writeHead(200, { 'content-type': type }).end(asset);
      } catch {
        res.destroy();
      }
    } else {
      res.writeHead(404).end();
    }
  });
  try {
    server.listen(
      Number(process.env.WF_PORT_BASE || 0) + (process.env.WF_PORT_BASE ? 4 : 0),
      '127.0.0.1'
    );
    await once(server, 'listening');
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.clock.install({ time: new Date(0) });
    await page.clock.pauseAt(new Date('1970-01-02'));
    const origin = `http://127.0.0.1:${server.address().port}`;
    await page.goto(origin, { waitUntil: 'commit' });
    await expect
      .poll(() => transfers.size, { message: 'browser requested the startup WASM' })
      .toBe(1);

    const failure = page.getByText('启动失败', { exact: true });
    const message = page.locator('#root [role="alert"] pre').first();
    const status = page.locator('#boot-status');
    await expect(status).toHaveText(`正在加载 Lody OSS… ${initialBytes} 字节`);
    for (let elapsed = 0; elapsed <= 60_000; elapsed += 10_000) {
      if (elapsed > 0) await page.clock.runFor(10_000);
      assert.deepEqual(
        await message.allTextContents(),
        [],
        `startup failed at ${elapsed} ms during transfer`
      );
      const chunk = pendingBytes.subarray(sent, sent + chunkSize);
      sent += chunk.length;
      assert.ok(transfers.size > 0, 'the WASM transfer is still open');
      await Promise.all(
        Array.from(
          transfers,
          (transfer) =>
            new Promise((done, fail) =>
              transfer.write(chunk, (error) => (error ? fail(error) : done()))
            )
        )
      );
      await expect(status).toHaveText(`正在加载 Lody OSS… ${initialBytes + sent} 字节`);
    }
    await page.clock.runFor(19_999);
    assert.deepEqual(await message.allTextContents(), [], 'startup failed before 20 seconds idle');
    await page.clock.runFor(1);
    assert.ok(await failure.isVisible(), 'startup did not fail at 20 seconds idle');
    assert.ok(await message.isVisible(), 'the stalled stage and byte count are visible');
    const failureMessage = await message.textContent();
    assert.match(failureMessage, new RegExp(`加载超时：下载.+已下载 ${initialBytes + sent} 字节`));
    t.diagnostic(
      `60,000 ms progressing, 19,999 ms idle without failure, 20,000 ms idle: ${failureMessage}`
    );

    const screenshotPath = process.env.LODY_WATCHDOG_SCREENSHOT;
    if (screenshotPath) {
      await page.clock.resume();
      await page.screenshot({ path: screenshotPath, animations: 'disabled' });
    }
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});
