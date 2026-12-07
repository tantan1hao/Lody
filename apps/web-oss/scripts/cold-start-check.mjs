import { createRequire } from 'node:module';

const require = createRequire(
  new URL('../../../packages/components/package.json', import.meta.url)
);
const { chromium } = require('@playwright/test');
const viewport = { width: 390, height: 844 };
const latencyMs = 100;
const downloadBytesPerSecond = 190_000;
const budgetMs = 20_000;
const budgetBytes = 3_000_000;
const budgetRequests = 110;
const deferredAsset =
  /^\/assets\/(?:agent-role-editor-dialog|chat-composer|chat-landing-view|desktop-run-config-menu|mobile-inline-picker|mobile-new-chat-sheet|session-chat-input-area|session-usage-popover|session-detail|use-composer-cycle-commands|terminal-dock|visual-annotation-comments-overlay|mermaid)-/i;
const observationTimeoutMs = 45_000;

function observeTransfers(cdp) {
  let documentRequest;
  const transfers = new Map();
  const redirected = [];
  cdp.on(
    'Network.requestWillBeSent',
    ({ requestId, request, type, timestamp, wallTime, redirectResponse }) => {
      if (!documentRequest && type === 'Document') documentRequest = { timestamp, wallTime };
      if (!/^https?:/.test(request.url)) return;
      const previous = transfers.get(requestId);
      if (previous && redirectResponse) {
        previous.status = redirectResponse.status;
        previous.finished = timestamp;
        const remainder = redirectResponse.encodedDataLength - previous.arrived;
        if (remainder > 0) previous.chunks.push([timestamp, remainder]);
        redirected.push(previous);
      }
      transfers.set(requestId, {
        path: new URL(request.url).pathname,
        timestamp,
        chunks: [],
        arrived: 0,
      });
    }
  );
  cdp.on('Network.responseReceived', ({ requestId, response, timestamp }) => {
    const transfer = transfers.get(requestId);
    if (!transfer) return;
    transfer.status = response.status;
    transfer.mimeType = response.mimeType;
    transfer.encoding = Object.entries(response.headers).find(
      ([name]) => name.toLowerCase() === 'content-encoding'
    )?.[1];
    if (response.encodedDataLength > 0) {
      transfer.arrived += response.encodedDataLength;
      transfer.chunks.push([timestamp, response.encodedDataLength]);
    }
  });
  cdp.on('Network.dataReceived', ({ requestId, encodedDataLength, timestamp }) => {
    const transfer = transfers.get(requestId);
    if (!transfer || encodedDataLength <= 0) return;
    transfer.arrived += encodedDataLength;
    transfer.chunks.push([timestamp, encodedDataLength]);
  });
  cdp.on('Network.loadingFinished', ({ requestId, encodedDataLength, timestamp }) => {
    const transfer = transfers.get(requestId);
    if (!transfer) return;
    transfer.finished = timestamp;
    const remainder = encodedDataLength - transfer.arrived;
    if (remainder > 0) transfer.chunks.push([timestamp, remainder]);
  });
  cdp.on('Network.loadingFailed', ({ requestId, errorText, canceled }) => {
    const transfer = transfers.get(requestId);
    if (transfer && !canceled) transfer.error = errorText;
  });
  return (wallMs, sinceWallMs = -Infinity) => {
    if (!documentRequest) return [];
    const cutoff = documentRequest.timestamp + wallMs / 1000 - documentRequest.wallTime;
    const since = documentRequest.timestamp + sinceWallMs / 1000 - documentRequest.wallTime;
    return [...redirected, ...transfers.values()]
      .filter((transfer) => transfer.timestamp >= since && transfer.timestamp <= cutoff)
      .map(({ path, status, mimeType, encoding, error, timestamp, chunks, finished }) => ({
        path,
        status,
        mimeType,
        encoding,
        error,
        startMs: Math.round((timestamp - documentRequest.timestamp) * 1000),
        endMs:
          finished === undefined
            ? undefined
            : Math.round((finished - documentRequest.timestamp) * 1000),
        bytes: chunks.reduce((sum, [at, bytes]) => sum + (at <= cutoff ? bytes : 0), 0),
      }));
  };
}

async function measureFirstTap(page, transfersAt, homeWallMs) {
  const ready = await page.waitForFunction(
    () =>
      document.querySelector('[data-home-prefetch="ready"]') &&
      performance.timeOrigin + performance.now(),
    undefined,
    { timeout: 20_000 }
  );
  const prefetch = transfersAt(await ready.jsonValue(), homeWallMs).filter(({ path }) =>
    path.startsWith('/assets/')
  );
  await page.getByRole('tab', { name: '更多', exact: true }).click();
  const entry = page.locator('[data-mobile-more-entry="chat"] > button').first();
  await entry.evaluate((button) => {
    button.addEventListener('click', () => performance.mark('cold-first-tap'), { once: true });
  });
  await entry.click();
  const visible = await page.waitForFunction(() => {
    const row = Array.from(document.querySelectorAll('.mobile-home-shell button')).find((element) =>
      element.textContent.includes('Cold-start secondary conversation')
    );
    return row?.checkVisibility() ? performance.now() : null;
  });
  const end = await visible.jsonValue();
  const { origin, start } = await page.evaluate(() => ({
    origin: performance.timeOrigin,
    start: performance.getEntriesByName('cold-first-tap')[0].startTime,
  }));
  const files = transfersAt(origin + end, origin + start);
  return {
    prefetch,
    ms: Math.round(end - start),
    kb: files.reduce((sum, file) => sum + file.bytes, 0) / 1000,
    files,
  };
}

async function measureImmediateTap(page, transfersAt, homeWallMs) {
  const { start, wasReady } = await page
    .getByRole('tab', { name: '对话', exact: true })
    .evaluate((button) => {
      const wasReady = Boolean(document.querySelector('[data-home-prefetch="ready"]'));
      const start = performance.timeOrigin + performance.now();
      button.click();
      return { start, wasReady };
    });
  await page
    .getByText('Synthetic main brain conversation history', { exact: true })
    .first()
    .waitFor({ state: 'visible', timeout: 35_000 });
  const end = await page.evaluate(() => performance.timeOrigin + performance.now());
  const files = transfersAt(end, start);
  return {
    ms: Math.round(end - start),
    afterHomeMs: Math.round(start - homeWallMs),
    prefetchReadyAtClick: wasReady,
    kb: files.reduce((sum, file) => sum + file.bytes, 0) / 1000,
    files,
  };
}

async function measure(url) {
  const localOnly = process.env.LODY_COLD_START_LOCAL_ONLY === '1';
  const { hostname, origin, protocol } = new URL(url);
  if (
    localOnly &&
    (protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(hostname))
  ) {
    throw new Error('Local-only checks require a loopback HTTP URL');
  }
  const args =
    process.env.VERIFY_LODY_SINGLE_PROCESS === '1'
      ? ['--single-process', '--no-zygote', '--disable-gpu', '--disable-software-rasterizer']
      : [];
  const browser = await chromium.launch({ headless: true, args });
  let context;
  try {
    context = await browser.newContext({
      locale: 'zh-CN',
      viewport,
      isMobile: true,
      hasTouch: true,
      serviceWorkers: 'block',
    });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    const transfersAt = observeTransfers(cdp);
    const pageErrors = [];
    const directSidecarRequests = [];
    page.on('pageerror', (error) => pageErrors.push(error.name));
    page.on('request', (request) => {
      const { pathname } = new URL(request.url());
      if (pathname.endsWith('.br')) directSidecarRequests.push(pathname);
    });
    await cdp.send('Network.enable');
    if (process.env.LODY_COLD_START_GZIP_ONLY === '1') {
      await cdp.send('Network.setAcceptedEncodings', { encodings: ['gzip'] });
    }
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    if (localOnly) {
      await cdp.send('Network.setBlockedURLs', {
        urlPatterns: [{ urlPattern: `${origin}/*`, block: false }],
        urls: ['http://*', 'https://*', 'ws://*', 'wss://*'],
      });
    }
    // The first screen must fit even when HTTP cache reuse is disabled.
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: latencyMs,
      downloadThroughput: downloadBytesPerSecond,
      uploadThroughput: downloadBytesPerSecond,
    });
    let firstScreen;
    let navigationError;
    try {
      await page.goto(url, { waitUntil: 'commit', timeout: observationTimeoutMs });
      const handle = await page.waitForFunction(
        () => {
          function visible(element) {
            if (!element?.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
              return false;
            const { top, bottom, left, right } = element.getBoundingClientRect();
            return bottom > 0 && right > 0 && top < innerHeight && left < innerWidth;
          }
          const root = document.getElementById('root');
          const workspaceIcon = root?.querySelector(
            '.mobile-home-shell > header [data-workspace-identity] > img'
          );
          const failure = root?.querySelector('[data-role="status"]')?.closest('[role="alert"]');
          const home = ['decide', 'run'].every((row) => {
            const element = root?.querySelector(`[data-home-glance-row="${row}"]`);
            return visible(element) && Boolean(element.textContent.trim());
          })
            ? 'task-rows'
            : visible(root?.querySelector('[data-home-glance-empty]'))
              ? 'empty-board'
              : undefined;
          const visibleTabs = Array.from(root?.querySelectorAll('[role="tab"]') ?? [])
            .filter(visible)
            .map((tab) => tab.textContent.trim());
          const homeNavigation =
            visibleTabs.some((label) => /^(Home|首页)$/.test(label)) &&
            visibleTabs.some((label) => /^(Chat|对话)$/.test(label));
          const login = root?.querySelector('input[type="password"]');
          const type =
            visible(failure) && /启动失败|Boot failed/.test(failure.innerText)
              ? 'boot-failed'
              : visible(login)
                ? 'login-required'
                : home && homeNavigation
                  ? 'home-content'
                  : undefined;
          return (
            type && {
              type,
              timeMs: Math.round(performance.now()),
              wallMs: performance.timeOrigin + performance.now(),
              home,
              homeComplete:
                type === 'home-content' &&
                visible(root?.querySelector('.mobile-home-shell > header')) &&
                (!workspaceIcon || (visible(workspaceIcon) && workspaceIcon.naturalWidth > 0)) &&
                Array.from(
                  root?.querySelectorAll('.mobile-workspace-dock [role="tablist"] [role="tab"]') ??
                    []
                ).filter(visible).length === 3,
              detail: type === 'boot-failed' ? failure.innerText : undefined,
            }
          );
        },
        undefined,
        { timeout: observationTimeoutMs }
      );
      firstScreen = await handle.jsonValue();
    } catch (error) {
      navigationError = error.name;
    }
    const transfers = transfersAt(firstScreen?.wallMs ?? Date.now());
    const unexpectedRequests = transfers
      .filter(({ path }) => deferredAsset.test(path))
      .map(({ path }) => path);
    const immediateTap =
      process.env.LODY_COLD_START_IMMEDIATE_TAP === '1'
        ? await measureImmediateTap(page, transfersAt, firstScreen.wallMs)
        : undefined;
    const screenshot = process.env.LODY_COLD_START_SCREENSHOT;
    if (screenshot) await page.screenshot({ path: screenshot, timeout: 5000 });
    const aria = process.env.LODY_COLD_START_ARIA === '1'
      ? await page.locator('.mobile-home-shell').ariaSnapshot({ timeout: 5000 })
      : undefined;
    const firstTap =
      process.env.LODY_COLD_START_FIRST_TAP === '1'
        ? await measureFirstTap(page, transfersAt, firstScreen.wallMs)
        : undefined;
    const result = {
      outcome: firstScreen?.type ?? 'timeout-or-navigation-error',
      viewport,
      latencyMs,
      downloadBytesPerSecond,
      budgetMs,
      budgetBytes,
      budgetRequests,
      homeContentMs: firstScreen?.type === 'home-content' ? firstScreen.timeMs : null,
      home: firstScreen?.home,
      homeComplete: firstScreen?.homeComplete ?? false,
      observedAtMs: firstScreen?.timeMs ?? null,
      downloadedBytes: transfers.reduce((sum, transfer) => sum + transfer.bytes, 0),
      requestCount: transfers.length,
      unexpectedRequests,
      detail: firstScreen?.detail,
      navigationError,
      pageErrors,
      directSidecarRequests,
      aria,
      transfers,
      firstTap,
      immediateTap,
    };
    console.log(JSON.stringify(result, null, 2));
    if (
      result.homeContentMs === null ||
      result.homeContentMs > budgetMs ||
      result.downloadedBytes > budgetBytes ||
      result.requestCount > budgetRequests ||
      result.unexpectedRequests.length > 0
    ) {
      process.exitCode = 1;
    }
  } finally {
    try {
      await context?.close();
    } finally {
      await browser.close();
    }
  }
}

if (process.argv.length !== 3) {
  console.error('Usage: node cold-start-check.mjs <http(s)://url>');
  process.exitCode = 2;
} else {
  const url = new URL(process.argv[2]);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Expected an HTTP(S) URL without credentials');
  }
  await measure(url.href);
}
