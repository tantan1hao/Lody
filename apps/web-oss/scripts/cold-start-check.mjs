import { createRequire } from 'node:module';

const require = createRequire(
  new URL('../../../packages/components/package.json', import.meta.url)
);
const { chromium } = require('@playwright/test');
const viewport = { width: 390, height: 844 };
const latencyMs = 100;
const downloadBytesPerSecond = 190_000;
const budgetMs = 20_000;
const budgetBytes = (downloadBytesPerSecond * budgetMs) / 1000;
const observationTimeoutMs = 45_000;

function observeTransfers(cdp) {
  let documentRequest;
  const transfers = new Map();
  cdp.on('Network.requestWillBeSent', ({ requestId, request, type, timestamp, wallTime }) => {
    if (!documentRequest && type === 'Document') documentRequest = { timestamp, wallTime };
    if (!/^https?:/.test(request.url)) return;
    transfers.set(requestId, {
      path: new URL(request.url).pathname,
      timestamp,
      chunks: [],
      arrived: 0,
    });
  });
  cdp.on('Network.responseReceived', ({ requestId, response, timestamp }) => {
    const transfer = transfers.get(requestId);
    if (!transfer) return;
    transfer.status = response.status;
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
  return (wallMs) => {
    if (!documentRequest) return [];
    const cutoff = documentRequest.timestamp + wallMs / 1000 - documentRequest.wallTime;
    return [...transfers.values()]
      .filter((transfer) => transfer.timestamp <= cutoff)
      .map(({ path, status, encoding, error, timestamp, chunks, finished }) => ({
        path,
        status,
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

async function measure(url) {
  const localOnly = process.env.LODY_COLD_START_LOCAL_ONLY === '1';
  const { hostname, origin, protocol } = new URL(url);
  if (
    localOnly &&
    (protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(hostname))
  ) {
    throw new Error('Local-only checks require a loopback HTTP URL');
  }
  const browser = await chromium.launch({ headless: true });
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
    page.on('pageerror', (error) => pageErrors.push(error.name));
    await cdp.send('Network.enable');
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
          const failure = root?.querySelector('[data-role="status"]')?.closest('[role="alert"]');
          const home = ['decide', 'run'].every((row) => {
            const element = root?.querySelector(`[data-home-glance-row="${row}"]`);
            return visible(element) && Boolean(element.textContent.trim());
          })
            ? 'task-rows'
            : visible(root?.querySelector('[data-home-glance-empty]'))
              ? 'empty-board'
              : undefined;
          const login = root?.querySelector('input[type="password"]');
          const type =
            visible(failure) && /启动失败|Boot failed/.test(failure.innerText)
              ? 'boot-failed'
              : visible(login)
                ? 'login-required'
                : home
                  ? 'home-content'
                  : undefined;
          return (
            type && {
              type,
              timeMs: Math.round(performance.now()),
              wallMs: performance.timeOrigin + performance.now(),
              home,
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
    const screenshot = process.env.LODY_COLD_START_SCREENSHOT;
    if (screenshot) await page.screenshot({ path: screenshot, timeout: 5000 });
    const result = {
      outcome: firstScreen?.type ?? 'timeout-or-navigation-error',
      viewport,
      latencyMs,
      downloadBytesPerSecond,
      budgetMs,
      budgetBytes,
      homeContentMs: firstScreen?.type === 'home-content' ? firstScreen.timeMs : null,
      home: firstScreen?.home,
      observedAtMs: firstScreen?.timeMs ?? null,
      downloadedBytes: transfers.reduce((sum, transfer) => sum + transfer.bytes, 0),
      detail: firstScreen?.detail,
      navigationError,
      pageErrors,
      transfers,
    };
    console.log(JSON.stringify(result, null, 2));
    if (
      result.homeContentMs === null ||
      result.homeContentMs > budgetMs ||
      result.downloadedBytes > budgetBytes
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
