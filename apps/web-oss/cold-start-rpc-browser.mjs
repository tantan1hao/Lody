import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { runningFixture, withColdStartFixture } from './cold-start-session-browser.mjs';

const require = createRequire(new URL('../../packages/components/package.json', import.meta.url));
const { chromium, expect } = require('@playwright/test');
const { machineId, sessionId, turnId } = runningFixture;

export async function assertColdRpcRecovery({ dist, log, exhaust = false }) {
  const html = await readFile(join(dist, 'index.html'), 'utf8');
  const rpcPath = html.match(/data-module="workspace-machine-rpc" data-src="([^"]+)"/)?.[1];
  const chatPath = html.match(/data-module="chat-landing" data-src="([^"]+)"/)?.[1];
  assert.ok(rpcPath && chatPath, 'Missing deferred Web assets');
  return withColdStartFixture({ dist, running: true }, async (upstream) => {
    const { EphemeralStore } = require('loro-crdt');
    const { EphemeralStoreAdaptor, EphemeralStreamCrdt } = await import(
      new URL(
        '../../packages/components/node_modules/@loro-dev/streams-crdt/dist/loro.js',
        import.meta.url
      )
    );
    const store = new EphemeralStore(90_000);
    const presence = new EphemeralStreamCrdt({
      streamUrl: upstream + '/ds/lody/lw_local%3Ameta?ephemeral=presence',
      auth: () => undefined,
      adaptor: EphemeralStoreAdaptor(store),
    });
    const key = `session:${sessionId}:cold-fixture`;
    const requestPath = `/ds/lody/lw_local:rpc:req:${machineId}`;
    const events = [];
    const record = (event) => events.push({ ...event, at: Date.now() });
    const chat = Promise.withResolvers();
    const retry = Promise.withResolvers();
    let originals = 0;
    let browser;
    let relayError;

    async function replyToCancel(payload) {
      assert.equal(payload.params.sessionId, sessionId);
      assert.equal(payload.params.turnId, turnId);
      assert.match(payload.replyTo, /^lw_local:rpc:res:/);
      const replyUrl = upstream + '/ds/lody/' + encodeURIComponent(payload.replyTo);
      const ready = await fetch(replyUrl, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(5_000),
      });
      await ready.body?.cancel();
      assert.ok(ready.ok, `Cancel reply stream returned ${ready.status}`);
      const response = await fetch(replyUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: payload.id,
          method: 'session/cancel',
          rpcVersion: '1',
          machineId,
          result: { type: 'session/cancel_response', success: true, sessionId },
        }),
        signal: AbortSignal.timeout(5_000),
      });
      await response.body?.cancel();
      assert.ok(response.ok, `Cancel response append returned ${response.status}`);
      record({ event: 'cancel-response', status: response.status, turnId });
      const readback = await fetch(replyUrl + '?offset=-1', { signal: AbortSignal.timeout(5_000) });
      assert.ok(readback.ok, `Reading cancel response returned ${readback.status}`);
      const confirmed = await readback.text();
      assert.ok(confirmed.includes(payload.id) && confirmed.includes('session/cancel_response'));
      record({ event: 'cancel-response-readback', status: readback.status, turnId });
      store.delete(key);
    }

    const forward = async (incoming, outgoing) => {
      const url = new URL(incoming.url, upstream);
      const path = url.pathname;
      const originalRpc = path === rpcPath && !url.search;
      const replay = path === rpcPath && url.searchParams.has('lody-module-retry');
      const cut = (originalRpc && ++originals === 1) || (exhaust && replay);
      if (originalRpc && !cut) {
        record({ event: 'original-url-request', url: incoming.url, status: 503 });
        outgoing.writeHead(503).end();
        return;
      }
      if (path === chatPath) await chat.promise;
      if (path === rpcPath && !originalRpc) {
        record({ event: 'rpc-retry-request', url: incoming.url });
        await retry.promise;
      }
      if (outgoing.destroyed) return;
      const isRpcPost = incoming.method === 'POST' && decodeURIComponent(path) === requestPath;
      const posted = [];
      if (isRpcPost) incoming.on('data', (chunk) => posted.push(chunk));
      const proxy = request(
        url,
        {
          method: incoming.method,
          headers:
            path === rpcPath
              ? { ...incoming.headers, 'accept-encoding': 'identity' }
              : incoming.headers,
        },
        async (body) => {
          try {
            if (path === '/.well-known/lody-oss.json') {
              const chunks = [];
              for await (const chunk of body) chunks.push(chunk);
              const config = JSON.parse(Buffer.concat(chunks));
              config.controlOrigin = `http://127.0.0.1:${relay.address().port}`;
              outgoing
                .writeHead(200, { 'content-type': 'application/json' })
                .end(JSON.stringify(config));
              return;
            }

            if (path === rpcPath) {
              const chunks = [];
              for await (const chunk of body) chunks.push(chunk);
              const script = Buffer.concat(chunks);
              if (cut) {
                const partial = script.subarray(0, Math.min(50_000, script.length >> 1));
                assert.ok(partial.length > 0);
                outgoing.writeHead(body.statusCode, {
                  'content-type': body.headers['content-type'],
                  'content-length': script.length,
                  connection: 'close',
                });
                await new Promise((resolve, reject) =>
                  outgoing.write(partial, (error) => (error ? reject(error) : resolve()))
                );
                record({
                  event: 'rpc-reset',
                  url: incoming.url,
                  status: body.statusCode,
                  bytes: partial.length,
                  total: script.length,
                });
                // Close after flushing the prefix. The advertised full length
                // makes the premature EOF a failed download on the browser.
                outgoing.socket.end();
              } else {
                outgoing.writeHead(body.statusCode, body.headers);
                outgoing.end(script);
                record({
                  event: 'rpc-complete',
                  url: incoming.url,
                  status: body.statusCode,
                  bytes: script.length,
                });
              }
              return;
            }

            outgoing.writeHead(body.statusCode, body.headers);
            await pipeline(body, outgoing);
            if (isRpcPost) {
              const payload = JSON.parse(Buffer.concat(posted));
              record({
                event: 'rpc-payload',
                method: payload.method,
                array: Array.isArray(payload),
              });
              if (payload.method === 'session/cancel' && body.statusCode < 300) {
                record({
                  event: 'cancel-request',
                  status: body.statusCode,
                  turnId: payload.params.turnId,
                });
                await replyToCancel(payload);
              }
            }
          } catch (error) {
            if (!outgoing.destroyed || isRpcPost || path === rpcPath) {
              relayError = error;
              record({ event: 'relay-error', path, message: error.message });
            }
            outgoing.destroy();
          }
        }
      );
      proxy.on('error', () => outgoing.destroy());
      incoming.on('close', () => {
        if (!incoming.complete) proxy.destroy();
      });
      outgoing.on('close', () => {
        if (!outgoing.writableFinished) proxy.destroy();
      });
      incoming.pipe(proxy);
    };
    const relay = createServer(forward);
    const streamsRelay = createServer(forward);

    try {
      const requestStream = await fetch(upstream + requestPath, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(5_000),
      });
      await requestStream.body?.cancel();
      assert.ok(requestStream.ok, 'Synthetic cancel endpoint must accept RPC requests');
      const joined = await presence.join({});
      assert.ok(joined.ok, 'Synthetic running presence must join the isolated room');
      store.set(key, {
        kind: 'session',
        sessionId,
        machineId,
        instanceId: 'cold-fixture',
        status: { type: 'running' },
        updatedAt: Date.now(),
      });
      relay.listen(0, '127.0.0.1');
      streamsRelay.listen(0, '127.0.0.1');
      await Promise.all([once(relay, 'listening'), once(streamsRelay, 'listening')]);
      const origin = `http://127.0.0.1:${relay.address().port}`;
      const streamsOrigin = `http://127.0.0.1:${streamsRelay.address().port}`;
      const args =
        process.env.VERIFY_LODY_SINGLE_PROCESS === '1'
          ? ['--single-process', '--no-zygote', '--disable-gpu', '--disable-software-rasterizer']
          : [];
      browser = await chromium.launch({ headless: true, args });
      const page = await browser.newPage({
        viewport: { width: 390, height: 844 },
        locale: 'zh-CN',
        isMobile: true,
        hasTouch: true,
        serviceWorkers: 'block',
      });
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Network.enable');
      await cdp.send('Network.setBlockedURLs', {
        urlPatterns: [origin, streamsOrigin].map((local) => ({
          urlPattern: `${local}/*`,
          block: false,
        })),
        urls: ['http://*', 'https://*', 'ws://*', 'wss://*'],
      });
      // The loopback server speaks HTTP/1.1. Keep live reads in a separate
      // socket pool so they cannot starve the RPC control request.
      await page.route(`${origin}/ds/**`, async (route) => {
        const { pathname, search } = new URL(route.request().url());
        if (route.request().method() === 'GET' && search.includes('live=sse')) {
          return route.continue({ url: streamsOrigin + pathname + search });
        }
        return route.continue();
      });
      page.on('pageerror', (error) => record({ event: 'page-error', message: error.message }));
      page.on('requestfailed', (request) => {
        if (new URL(request.url()).pathname === rpcPath) {
          record({
            event: 'browser-failure',
            url: request.url(),
            error: request.failure()?.errorText,
          });
        }
      });
      page.on('console', (message) => {
        if (/rpc|cancel|stop|dynamically imported/i.test(message.text())) {
          record({ event: 'browser-console', message: message.text() });
        }
      });
      await page.addInitScript(() => localStorage.setItem('debug', 'lody:*'));
      await page.goto(origin, { waitUntil: 'commit' });
      await expect(page.locator('[data-home-glance-row="run"]')).toBeVisible({ timeout: 20_000 });
      await expect.poll(() => events.some(({ event }) => event === 'rpc-reset')).toBe(true);
      await page.getByRole('tab', { name: '更多', exact: true }).click();
      const chatButton = page.locator('[data-mobile-more-entry="chat"] > button').first();
      await chatButton.click();
      await expect(chatButton).toHaveAttribute('aria-busy', 'true');
      record({ event: 'chat-tab-pending' });
      chat.resolve();
      retry.resolve();
      await expect(
        page.getByText('Cold-start secondary conversation', { exact: true }).first()
      ).toBeVisible();
      await page.getByRole('tab', { name: '对话', exact: true }).click();
      const stop = page.getByRole('button', { name: '停止', exact: true });
      await expect(stop).toBeVisible({ timeout: 15_000 });
      await stop.click();
      record({ event: 'stop-clicked' });
      if (exhaust) {
        const failure = page.locator('[data-deferred-download-failure]');
        const reload = failure.getByRole('button', { name: '重试', exact: true });
        await expect(reload).toBeVisible({ timeout: 15_000 });
        assert.deepEqual(
          events
            .filter(({ event }) => event === 'rpc-reset')
            .map(({ url }) => new URL(url, origin).search),
          ['', '?lody-module-retry=1', '?lody-module-retry=2']
        );
        assert.ok(!events.some(({ event }) => event === 'cancel-request'));
        record({ event: 'rpc-retries-exhausted', copy: await failure.innerText() });
        await reload.click();
        await expect(stop).toBeVisible({ timeout: 20_000 });
        await expect(failure).toHaveCount(0);
        assert.ok(!events.some(({ event }) => event === 'cancel-request'));
        record({ event: 'recovered-running-session' });
        await stop.click();
        record({ event: 'stop-clicked-after-recovery' });
      }
      await expect
        .poll(() => events.find(({ event }) => event === 'cancel-response-readback'), {
          timeout: 10_000,
        })
        .toMatchObject({ turnId });
      await expect(stop).toBeHidden();
      assert.ifError(relayError);
      assert.ok(
        events.some(
          ({ event, url, status }) =>
            event === 'rpc-complete' &&
            url.includes(exhaust ? '?lody-deferred-retry=' : '?lody-module-retry=') &&
            status === 200
        )
      );
      if (!exhaust) {
        // A second literal import reveals whether this engine reuses the failed entry.
        const requestsBeforeRepeat = originals;
        const rejected = await page.evaluate(async (url) => {
          try {
            await import(url);
            return false;
          } catch {
            return true;
          }
        }, rpcPath);
        record({
          event: 'same-url-import',
          rejected,
          newRequests: originals - requestsBeforeRepeat,
        });
      }
      record({ event: 'stop-finished' });
      return events;
    } finally {
      chat.resolve();
      retry.resolve();
      await writeFile(log, events.map((event) => JSON.stringify(event)).join('\n') + '\n');
      await browser?.close();
      relay.closeAllConnections();
      streamsRelay.closeAllConnections();
      await Promise.all(
        [relay, streamsRelay].map((server) => new Promise((resolve) => server.close(resolve)))
      );
      await presence.close();
      store.destroy();
    }
  });
}
