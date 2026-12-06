import { createServer, type Server, type ServerResponse } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { chromium, type Browser, type Page } from '@playwright/test';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

let browser: Browser;
let server: Server;
let page: Page;
let origin: string;
let session = false;
let asset: 'pending' | 'failed' | 'ready' = 'ready';
let navigations = 0;
let assetRequests = 0;
let completedAssetBytes = 0;
let startupWasm: string;
let startupWasmBytes: number;
let shortenStartupWasm = false;
let partialWasmResponse: ServerResponse | undefined;
const partialWasmBytes = 8_192;
const pending = new Set<ServerResponse>();
const web = new URL('../../../apps/web-oss/', import.meta.url);
const buildTimeoutMs = 300_000;
let ownedDist: string | undefined;

beforeAll(async () => {
  const prebuiltDist = process.env.LODY_BOOT_TEST_DIST;
  const dist = prebuiltDist
    ? resolve(prebuiltDist)
    : (ownedDist = await mkdtemp(join(tmpdir(), 'lody-boot-test-')));
  if (ownedDist) {
    const vitePackage = createRequire(web).resolve('vite/package.json');
    const vite = join(dirname(vitePackage), 'bin', 'vite.js');
    await promisify(execFile)(
      process.execPath,
      [vite, 'build', '--outDir', dist, '--logLevel', 'warn'],
      { cwd: web, timeout: buildTimeoutMs },
    );
  }
  const html = await readFile(join(dist, 'index.html'), 'utf8');
  const appPath = html.match(/\bimport\("(?<path>\/assets\/[^"]+\.js)"\)/)?.groups?.path;
  if (!appPath) throw new Error('Missing application module in production HTML');
  const otherAssets = [...html.matchAll(/<link\b[^>]*href="([^"]+)"[^>]*\bdata-lody-boot\b/g)]
    .map(([, path]) => path)
    .filter((path) => path.endsWith('.wasm'));
  const loroWasm = otherAssets.find((path) => path.startsWith('/assets/loro_wasm_bg-'));
  if (!loroWasm) throw new Error('Missing Loro WASM in production boot assets');
  startupWasm = loroWasm;
  startupWasmBytes = (await stat(join(dist, startupWasm))).size;
  for (const path of otherAssets) completedAssetBytes += (await stat(join(dist, path))).size;

  server = createServer(async (request, response) => {
    const path = new URL(request.url!, 'http://localhost').pathname;
    if (path === '/session/status') {
      response.writeHead(session ? 200 : 401, { 'Content-Type': 'text/plain' }).end();
      return;
    }
    if (path === '/.well-known/lody-oss.json') {
      const release = 'https://example.invalid/releases/';
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        version: 1,
        controlOrigin: origin,
        workspace: { id: 'web-boot', slug: 'web-boot', name: 'Web Boot' },
        user: { id: 'browser-test', name: 'Browser Test' },
        ntfy: { baseUrl: release, topic: 'test' },
        downloads: { pageUrl: release, macArm64Url: release, windowsX64Url: release },
        releaseManifestUrl: release,
      }));
      return;
    }
    if (path === appPath) {
      assetRequests++;
      if (asset === 'pending') {
        pending.add(response);
        response.on('close', () => pending.delete(response));
        return;
      }
      if (asset === 'failed') {
        response.writeHead(503).end();
        return;
      }
    }
    if (path.startsWith('/assets/')) {
      try {
        const content = await readFile(join(dist, path));
        const type = path.endsWith('.js')
          ? 'text/javascript'
          : path.endsWith('.css')
            ? 'text/css'
            : 'application/wasm';
        if (path === startupWasm && shortenStartupWasm) {
          shortenStartupWasm = false;
          partialWasmResponse = response;
          response.writeHead(200, {
            'Content-Type': type,
            'Content-Length': content.length,
            'Cache-Control': 'no-store',
          });
          response.write(content.subarray(0, partialWasmBytes));
          return;
        }
        response
          .writeHead(200, {
            'Content-Type': type,
            'Cache-Control': 'public, max-age=31536000, immutable',
          })
          .end(content);
      } catch {
        response.writeHead(404).end();
      }
      return;
    }
    if (path === '/' || path === '/login') {
      navigations++;
      response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }).end(html);
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(process.env.WF_PORT_BASE ? Number(process.env.WF_PORT_BASE) : 0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (typeof address !== 'object' || !address) throw new Error('Missing test server address');
  origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch(
    { headless: true, channel: existsSync(chromium.executablePath()) ? undefined : 'chrome' },
  );
}, buildTimeoutMs + 60_000);

afterAll(async () => {
  await browser?.close();
  server?.closeAllConnections();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (ownedDist) await rm(ownedDist, { recursive: true, force: true });
});

beforeEach(async () => {
  session = true;
  asset = 'ready';
  navigations = 0;
  assetRequests = 0;
  shortenStartupWasm = false;
  partialWasmResponse = undefined;
  page = await browser.newPage();
  await page.clock.install();
});

afterEach(async () => {
  partialWasmResponse?.destroy();
  for (const response of pending) response.destroy();
  await page?.close();
});

async function timeOutWithPendingScript() {
  asset = 'pending';
  await page.clock.pauseAt(Date.now() + 60_000);
  await page.goto(origin, { waitUntil: 'commit' });
  await expect.poll(() => assetRequests).toBe(1);
  await expect
    .poll(() => page.locator('#boot-status').textContent())
    .toBe(`正在加载 Lody OSS… ${completedAssetBytes} 字节`);
  await page.clock.runFor(19_999);
  expect(await page.getByRole('alert').count()).toBe(0);
  await page.clock.runFor(1);
}

async function appMounted() {
  await page.waitForURL(`${origin}/web-boot/chat`, { timeout: 6000 });
  expect(await page.getByRole('button', { name: '重试' }).count()).toBe(0);
}

describe.sequential('Web OSS startup', { timeout: 12_000 }, () => {
  it('shows the stalled download, received bytes and elapsed time after twenty seconds', async () => {
    await timeOutWithPendingScript();
    expect(await page.getByRole('alert').innerText({ timeout: 1500 })).toContain(
      `加载超时：下载应用资源，已下载 ${completedAssetBytes} 字节，已等 20 秒`
    );
    expect(await page.getByRole('button', { name: '重试' }).isVisible()).toBe(true);
  });

  it('reaches the app after one interrupted entry module download', async () => {
    let interrupted = false;
    await page.route(
      /\/assets\/main-.*\.js$/,
      async (route) => {
        interrupted = true;
        await route.abort('connectionreset');
      },
      { times: 1 }
    );
    await page.goto(origin, { waitUntil: 'commit' });
    await appMounted();
    expect(interrupted).toBe(true);
    expect(navigations).toBe(2);
    expect(await page.getByRole('alert').count()).toBe(0);
  });

  it('reaches the app after the server cuts off the startup WASM body', async () => {
    shortenStartupWasm = true;
    await page.goto(origin, { waitUntil: 'commit' });
    const received = completedAssetBytes - startupWasmBytes + partialWasmBytes;
    await expect
      .poll(() => page.locator('#boot-status').textContent())
      .toBe(`正在加载 Lody OSS… ${received} 字节`);
    // Once the browser has consumed body bytes, a socket reset reaches the boot stream.
    if (!partialWasmResponse) throw new Error('Missing partial WASM response');
    partialWasmResponse.destroy();
    await appMounted();
    expect(navigations).toBe(2);
    expect(await page.getByRole('alert').count()).toBe(0);
  });

  it('waits for the connection to return before reloading an interrupted boot', async () => {
    await page.route(
      /\/assets\/main-.*\.js$/,
      async (route) => {
        await page.context().setOffline(true);
        await route.abort('connectionreset');
      },
      { times: 1 }
    );
    await page.goto(origin, { waitUntil: 'commit' });
    await page.getByText('应用资源下载中断，正在等待网络恢复…').waitFor();
    expect(navigations).toBe(1);
    expect(await page.getByRole('alert').count()).toBe(0);

    await page.context().setOffline(false);
    await appMounted();
    expect(navigations).toBe(2);
  });

  it('stops after repeated download failures and lets the user retry', async () => {
    asset = 'failed';
    await page.goto(origin, { waitUntil: 'commit' });
    const retry = page.getByRole('button', { name: '重试' });
    await retry.waitFor();
    expect(await page.getByRole('alert').innerText()).toContain('应用资源下载失败');
    await page.getByText('诊断信息', { exact: true }).click();
    expect(await page.getByRole('alert').innerText()).toContain(`URL: ${origin}/`);
    await page.clock.fastForward(20_000);
    expect(navigations).toBe(3);
    expect(assetRequests).toBe(3);

    asset = 'ready';
    await retry.click();
    await appMounted();
    expect(navigations).toBe(4);
    expect(assetRequests).toBe(4);
  });

  it('reloads the document after timeout and opens the app on success', async () => {
    await timeOutWithPendingScript();
    await page.clock.resume();
    asset = 'ready';
    await page.getByRole('button', { name: '重试' }).click({ timeout: 1500 });
    await appMounted();
    expect(navigations).toBe(2);
    expect(assetRequests).toBe(2);
    expect(await page.getByRole('alert').count()).toBe(0);
  });

  it('stays successful after the deadline on a normal startup', async () => {
    await page.goto(origin);
    await appMounted();
    await page.clock.fastForward(20_000);
    expect(await page.getByRole('alert').count()).toBe(0);
  });

  it('opens the actual login form without requesting the application', async () => {
    session = false;
    const requestedAssets: string[] = [];
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith('/assets/')) requestedAssets.push(path);
    });
    await page.goto(`${origin}/login`);
    await page.getByLabel('用户名').waitFor({ timeout: 1500 });
    expect(await page.getByLabel('密码').getAttribute('type')).toBe('password');
    expect(await page.getByRole('button', { name: '登录' }).isVisible()).toBe(true);
    expect(requestedAssets).toEqual([]);
    expect(assetRequests).toBe(0);
  });

  it('returns to the home page with an existing valid session', async () => {
    await page.goto(`${origin}/login`);
    await expect.poll(() => navigations).toBe(2);
    await appMounted();
    expect(await page.getByRole('button', { name: '登录' }).count()).toBe(0);
  });
});
