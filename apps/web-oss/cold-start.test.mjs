import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const dist = process.env.LODY_COLD_START_DIST ??
  fileURLToPath(new URL('./dist', import.meta.url));
const html = await readFile(resolve(dist, 'index.html'), 'utf8');
const inline = html.match(/<script type="module">([\s\S]*?)<\/script>/)?.[1];
const entry = inline?.match(/import\(["'](\/assets\/[^"']+\.js)["']\)/)?.[1];
const entryBudget = 2_500_000;

test('startup JavaScript stays in budget and avoids the diagram runtime', async () => {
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
  assert.ok(size <= entryBudget, `startup JavaScript is ${size} B (budget ${entryBudget} B)`);
});

test('HTML preloads each primary WASM with the entry and authorizes its inline bootstrap', async () => {
  assert.ok(inline && entry);
  const links = html.match(/<link\b[^>]*\brel="(?:modulepreload|preload)"[^>]*>/g) ?? [];
  assert.ok(links.some((link) => link.includes(`href="${entry}"`)), 'missing entry preload');
  const assets = await readdir(resolve(dist, 'assets'));
  for (const wasm of ['loro_wasm_bg', 'flock_wasm_bg']) {
    const file = assets.find((name) => name.startsWith(wasm + '-') && name.endsWith('.wasm'));
    assert.ok(file, `missing ${wasm} artifact`);
    assert.ok(links.some((link) => link.includes(`href="/assets/${file}"`)), `missing ${wasm} preload`);
  }
  const csp = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/)?.[1];
  assert.ok(csp?.includes(`'sha256-${createHash('sha256').update(inline).digest('base64')}'`));
});

test('inline watchdog allows 60 seconds of progress and fails after 20 seconds idle', async () => {
  assert.ok(entry);
  const require = createRequire(new URL('../../packages/components/package.json', import.meta.url));
  const { chromium, expect } = require('@playwright/test');
  const { existsSync } = require('node:fs');
  const channel = existsSync(chromium.executablePath()) ? undefined : 'chrome';
  const browser = await chromium.launch({ headless: true, channel });
  const entryBytes = await readFile(resolve(dist, '.' + entry));
  let transfer;
  const server = createServer(async (req, res) => {
    if (req.url === '/session/status') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
    } else if (req.url === entry) {
      transfer = res;
      res.writeHead(200, { 'content-type': 'text/javascript' }).flushHeaders();
    } else if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html' }).end(html);
    } else if (req.url?.startsWith('/assets/')) {
      const path = resolve(dist, '.' + req.url);
      const type = path.endsWith('.wasm') ? 'application/wasm' : 'text/javascript';
      try {
        res.writeHead(200, { 'content-type': type }).end(await readFile(path));
      } catch {
        res.destroy();
      }
    } else {
      res.writeHead(404).end();
    }
  });
  try {
    server.listen(Number(process.env.WF_PORT_BASE || 0) + (process.env.WF_PORT_BASE ? 4 : 0), '127.0.0.1');
    await once(server, 'listening');
    const page = await browser.newPage();
    await page.clock.install({ time: new Date(0) });
    await page.clock.pauseAt(new Date(1000));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const response = page.waitForResponse(origin + entry);
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    await response;
    const failure = page.getByText('启动失败', { exact: true });
    const status = page.locator('#boot-status');
    for (let step = 0; step < 6; step++) {
      await page.clock.runFor(10_000);
      assert.equal(await failure.count(), 0);
      const before = await status.textContent();
      transfer.write(entryBytes.subarray(step * 8192, (step + 1) * 8192));
      await expect(status).not.toHaveText(before);
    }
    await page.clock.runFor(19_999);
    assert.equal(await failure.count(), 0);
    await page.clock.runFor(1);
    await expect(failure).toBeVisible();
    await expect(page.locator('#root [role=alert]').locator('pre').first()).toContainText(/下载.+\d+ 字节/);
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});
