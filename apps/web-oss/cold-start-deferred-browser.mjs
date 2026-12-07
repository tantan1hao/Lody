import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { withColdStartFixture } from './cold-start-session-browser.mjs';

const require = createRequire(new URL('../../packages/components/package.json', import.meta.url));
const { chromium, expect } = require('@playwright/test');

async function assertStyledFiles(page, assets, events) {
  await page.getByRole('button', { name: '会话标签页', exact: true }).click();
  await page.getByRole('button', { name: '文件', exact: true }).click();
  const title = page
    .getByRole('dialog', { name: '文件', exact: true })
    .getByText('文件', { exact: true })
    .last();
  await expect(title).toBeVisible();
  const linkedStyles = await page.evaluate(
    (paths) =>
      [...document.styleSheets]
        .filter(({ href }) => href && paths.includes(new URL(href).pathname))
        .map(({ href, cssRules }) => ({ path: new URL(href).pathname, rules: cssRules.length })),
    assets
  );
  for (const path of assets) {
    assert.ok(
      linkedStyles.some((entry) => entry.path === path && entry.rules > 0),
      path + ' has no active CSS rules'
    );
  }
  const row = page.getByRole('button', { name: 'cold-start-proof.txt', exact: true });
  await expect(row).toBeVisible({ timeout: 15_000 });
  const rowStyle = await row.evaluate((button) => {
    const style = getComputedStyle(button);
    return { display: style.display, paddingInlineStart: style.paddingInlineStart };
  });
  assert.deepEqual(rowStyle, { display: 'flex', paddingInlineStart: '16px' });
  const header = await title.evaluate((span) => {
    const style = getComputedStyle(span.closest('header'));
    return {
      display: style.display,
      height: parseInt(style.height, 10),
      border: style.borderBottomStyle,
    };
  });
  assert.deepEqual(header, { display: 'flex', height: 56, border: 'solid' });
  events.push({ event: 'styled-files', header, rowStyle, linkedStyles });
}

async function assertPrefetchAfterLeavingDashboard(browser, origin, results) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    locale: 'zh-CN',
    isMobile: true,
    hasTouch: true,
    serviceWorkers: 'block',
  });
  const meta = Promise.withResolvers();
  const events = [];
  results.push({ name: 'more-before-dashboard-ready', events });
  try {
    const page = await context.newPage();
    const requests = [];
    page.on('request', (req) => requests.push(new URL(req.url()).pathname));
    await page.addInitScript(() => {
      window.requestIdleCallback = (callback, options) => {
        if (!options?.timeout) throw new Error('Idle prefetch has no timeout');
        window.__testIdleTimeout = options.timeout;
        return window.setTimeout(
          () => callback({ didTimeout: true, timeRemaining: () => 0 }),
          options.timeout
        );
      };
      window.cancelIdleCallback = window.clearTimeout.bind(window);
    });
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (decodeURIComponent(url.pathname) === '/ds/lody/lw_local:meta/bootstrap') {
        await meta.promise;
      }
      return route.continue();
    });
    await page.goto(origin, { waitUntil: 'commit' });
    await expect(page.getByRole('tab', { name: '更多', exact: true })).toBeVisible();
    await expect(page.locator('[data-home-glance-row="run"]')).toHaveCount(0);
    await page.getByRole('tab', { name: '更多', exact: true }).click();
    await expect(page.locator('[data-mobile-more-entry="chat"]')).toBeVisible();
    meta.resolve();
    await expect(page.locator('[data-home-prefetch="ready"]')).toBeVisible({ timeout: 15_000 });
    assert.ok(requests.some((path) => /\/chat-landing-[\w-]{8}\.js$/.test(path)));
    assert.ok(requests.every((path) => !/\/session-detail-[\w-]{8}\.js$/.test(path)));
    events.push({
      event: 'prefetch-finished-on-more',
      idleTimeout: await page.evaluate(() => window.__testIdleTimeout),
    });
  } finally {
    meta.resolve();
    await context.close();
  }
}

export async function assertDeferredDownloadRecovery({ dist, log }) {
  const html = await readFile(join(dist, 'index.html'), 'utf8');
  const modulePath = (name) => {
    const value = html.match(new RegExp(`data-module="${name}" data-src="([^"]+)"`))?.[1];
    assert.ok(value, 'Missing deferred module: ' + name);
    return value;
  };
  const filenames = await readdir(join(dist, 'assets'));
  function asset(family, extension) {
    const pattern = new RegExp(`^${family}-[\\w-]{8}\\.${extension}$`);
    const name = filenames.find((filename) => pattern.test(filename));
    assert.ok(name, 'Missing ' + family + '.' + extension);
    return '/assets/' + name;
  }
  const styles = ['file-tree', 'session-changes-sidebar', 'mobile-project-file-browser'].map(
    (family) => asset(family, 'css')
  );
  const cases = [
    { name: 'chat-landing', path: modulePath('chat-landing'), chat: true },
    { name: 'mobile-chat-list', path: modulePath('mobile-chat-list-entry'), chat: true },
    { name: 'session-detail', path: modulePath('session-detail') },
    { name: 'session-dependency', path: asset('file-tree', 'js') },
    { name: 'session-stylesheet', path: styles[0] },
    { name: 'retry-exhaustion', path: styles[0], persistent: true },
  ];
  const results = [];
  const args =
    process.env.VERIFY_LODY_SINGLE_PROCESS === '1'
      ? ['--single-process', '--no-zygote', '--disable-gpu', '--disable-software-rasterizer']
      : [];
  try {
    await withColdStartFixture({ dist, files: true }, async (upstream) => {
      let browser = await chromium.launch({ headless: true, args });
      try {
        for (const scenario of cases) {
          const events = [];
          results.push({ name: scenario.name, target: scenario.path, events });
          const raw = await readFile(join(dist, scenario.path));
          let armed = true;
          let interruptions = 0;
          const relay = createServer(async (incoming, outgoing) => {
            const url = new URL(incoming.url, upstream);
            if (
              url.pathname === scenario.path &&
              armed &&
              (!interruptions || scenario.persistent)
            ) {
              const partial = raw.subarray(0, Math.min(50_000, raw.length >> 1));
              interruptions++;
              outgoing.writeHead(200, {
                'content-type': scenario.path.endsWith('.css') ? 'text/css' : 'text/javascript',
                'content-length': raw.length,
                connection: 'close',
              });
              await new Promise((resolve) => outgoing.write(partial, resolve));
              events.push({
                event: 'interrupted',
                url: incoming.url,
                bytes: partial.length,
                total: raw.length,
              });
              outgoing.socket?.end();
              return;
            }
            const forwarded = request(
              url,
              { method: incoming.method, headers: incoming.headers },
              async (response) => {
                if (url.pathname === '/.well-known/lody-oss.json') {
                  const chunks = [];
                  for await (const chunk of response) chunks.push(chunk);
                  const config = JSON.parse(Buffer.concat(chunks));
                  outgoing.writeHead(200, { 'content-type': 'application/json' }).end(
                    JSON.stringify({
                      ...config,
                      controlOrigin: `http://127.0.0.1:${relay.address().port}`,
                    })
                  );
                  return;
                }
                if (url.pathname === scenario.path) {
                  events.push({
                    event: 'response',
                    url: incoming.url,
                    status: response.statusCode,
                  });
                }
                outgoing.writeHead(response.statusCode, response.headers);
                void pipeline(response, outgoing).catch(() => outgoing.destroy());
              }
            );
            forwarded.on('error', () => outgoing.destroy());
            outgoing.on('close', () => {
              if (!outgoing.writableFinished) forwarded.destroy();
            });
            incoming.pipe(forwarded);
          });
          relay.listen(0, '127.0.0.1');
          await once(relay, 'listening');
          const origin = `http://127.0.0.1:${relay.address().port}`;
          const context = await browser.newContext({
            viewport: { width: 390, height: 844 },
            locale: 'zh-CN',
            isMobile: true,
            hasTouch: true,
            serviceWorkers: 'block',
          });
          const page = await context.newPage();
          try {
            page.on('pageerror', (error) =>
              events.push({ event: 'page-error', message: error.message })
            );
            page.on('console', (message) => {
              if (
                message.type() === 'error' &&
                /import|style|module|invalid|lody.*failed/i.test(message.text())
              ) {
                events.push({ event: 'browser-error', message: message.text().slice(0, 500) });
              }
            });
            const cdp = await context.newCDPSession(page);
            await cdp.send('Network.enable');
            await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
            await cdp.send('Network.setBlockedURLs', {
              urlPatterns: [origin, upstream].map((local) => ({
                urlPattern: local + '/*',
                block: false,
              })),
              urls: ['http://*', 'https://*', 'ws://*', 'wss://*'],
            });
            // The loopback fixture uses HTTP/1.1. Keep event streams from
            // occupying every socket while the Files drawer bootstraps.
            await page.route(origin + '/ds/**', (route) => {
              const req = route.request();
              const url = new URL(req.url());
              if (req.method() === 'GET' && url.searchParams.get('live') === 'sse') {
                return route.continue({ url: upstream + url.pathname + url.search });
              }
              return route.continue();
            });
            page.on('response', (response) => {
              if (decodeURIComponent(new URL(response.url()).pathname).includes(':fi:')) {
                events.push({
                  event: 'file-index-response',
                  url: response.url(),
                  status: response.status(),
                });
              }
            });
            page.on('requestfailed', (failure) => {
              if (new URL(failure.url()).pathname === scenario.path) {
                events.push({
                  event: 'browser-failure',
                  url: failure.url(),
                  reason: failure.failure()?.errorText,
                });
              }
            });
            await page.goto(origin, { waitUntil: 'commit' });
            await expect(page.locator('[data-home-glance-row="run"]')).toBeVisible({
              timeout: 20_000,
            });
            if (scenario.chat) {
              await page.getByRole('tab', { name: '更多', exact: true }).click();
              await page.locator('[data-mobile-more-entry="chat"] > button').first().click();
            } else {
              await page.getByRole('tab', { name: '对话', exact: true }).click();
            }
            const failure = page.locator('[data-deferred-download-failure]');
            const retry = failure.getByRole('button', { name: '重试', exact: true });
            await expect(retry).toBeVisible({ timeout: 15_000 });
            assert.equal(interruptions, 1);
            assert.ok(events.some(({ reason }) => reason === 'net::ERR_CONTENT_LENGTH_MISMATCH'));
            events.push({ event: 'failure-screen', copy: await failure.innerText() });
            await retry.click();
            events.push({ event: 'clicked-retry' });
            if (scenario.persistent) {
              await expect.poll(() => interruptions).toBeGreaterThan(1);
              await expect(retry).toBeVisible({ timeout: 15_000 });
              events.push({ event: 'retry-exhausted', copy: await failure.innerText() });
              armed = false;
              await retry.click();
              events.push({ event: 'clicked-retry-after-network-returned' });
            }
            if (scenario.chat) {
              await expect(
                page.getByText('Cold-start secondary conversation', { exact: true }).first()
              ).toBeVisible({ timeout: 20_000 });
            } else {
              await expect(
                page.getByText('Synthetic main brain conversation history', { exact: true }).first()
              ).toBeVisible({ timeout: 20_000 });
              await assertStyledFiles(page, styles, events);
              if (scenario.name === 'session-stylesheet') {
                await page.screenshot({ path: join(dirname(log), 'deferred-file-tree.png') });
              }
            }
            await expect(failure).toHaveCount(0);
            assert.ok(
              events.some(
                ({ event, url, status }) =>
                  event === 'response' &&
                  (scenario.persistent || url.includes('lody-deferred-retry=1')) &&
                  status === 200
              )
            );
            events.push({ event: 'destination-usable', retryClicks: scenario.persistent ? 2 : 1 });
          } catch (error) {
            events.push({
              event: 'assertion-failed',
              url: page.url(),
              visible: (
                await page
                  .locator('body')
                  .innerText({ timeout: 1500 })
                  .catch(() => '')
              ).slice(0, 600),
            });
            throw error;
          } finally {
            await context.close();
            relay.closeAllConnections();
            await new Promise((resolve) => relay.close(resolve));
          }
          // The sandbox's single-process Chromium cannot reopen a context
          // after the only previous context has closed.
          if (args.length) {
            await browser.close();
            browser = await chromium.launch({ headless: true, args });
          }
        }
        await assertPrefetchAfterLeavingDashboard(browser, upstream, results);
      } finally {
        await browser.close();
      }
    });
  } finally {
    await writeFile(log, JSON.stringify(results, null, 2) + '\n');
  }
}
