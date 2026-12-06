import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { withColdStartFixture } from './cold-start-session-browser.mjs';

const require = createRequire(new URL('../../packages/components/package.json', import.meta.url));
const { chromium, devices, expect, webkit } = require('@playwright/test');

export const webKitExecutable = webkit.executablePath();

export async function assertPartialEntryRecovery({ dist, log, emulateCachedFailure = false }) {
  const html = await readFile(join(dist, 'index.html'), 'utf8');
  const entry = html.match(/import\(["'](\/assets\/main-[^"']+\.js)["']\)/)?.[1];
  assert.ok(entry, 'missing Web entry module');
  return withColdStartFixture({ dist }, async (upstream) => {
    const transfers = [];
    let cutStarted = false;
    let resetEntry;
    let documentLoads = 0;
    const server = createServer((incoming, outgoing) => {
      const url = new URL(incoming.url, upstream);
      if (url.pathname === '/') documentLoads++;
      const isEntry = url.pathname === entry;
      if (emulateCachedFailure && isEntry && cutStarted && !url.search) {
        transfers.push({ url: incoming.url, status: 503, bytes: 0 });
        outgoing.writeHead(503).end();
        return;
      }
      const cut = isEntry && !cutStarted;
      if (cut) cutStarted = true;
      const proxy = request(
        url,
        { method: incoming.method, headers: incoming.headers },
        async (body) => {
          if (url.pathname === '/.well-known/lody-oss.json') {
            const chunks = [];
            for await (const chunk of body) chunks.push(chunk);
            const config = JSON.parse(Buffer.concat(chunks));
            config.controlOrigin = `http://127.0.0.1:${server.address().port}`;
            outgoing
              .writeHead(200, { 'Content-Type': 'application/json' })
              .end(JSON.stringify(config));
            return;
          }
          outgoing.writeHead(body.statusCode, body.headers);
          if (!isEntry) {
            await pipeline(body, outgoing).catch(() => {});
            return;
          }
          let bytes = 0;
          try {
            for await (const chunk of body) {
              const part = cut ? chunk.subarray(0, 50_000 - bytes) : chunk;
              bytes += part.length;
              await new Promise((resolve, reject) =>
                outgoing.write(part, (error) => (error ? reject(error) : resolve()))
              );
              if (cut && bytes === 50_000) {
                transfers.push({ url: incoming.url, status: body.statusCode, bytes, reset: true });
                resetEntry = () => outgoing.socket?.resetAndDestroy();
                return;
              }
            }
            outgoing.end();
            transfers.push({
              url: incoming.url,
              status: body.statusCode,
              bytes,
              complete: bytes === Number(body.headers['content-length']),
            });
          } catch {
            outgoing.destroy();
          }
        }
      );
      proxy.on('error', () => outgoing.destroy());
      incoming.pipe(proxy);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    let browser;
    try {
      const engine = emulateCachedFailure ? chromium : webkit;
      browser = await engine.launch({ headless: true });
      const page = await browser.newPage({ ...devices['iPhone 13'], serviceWorkers: 'block' });
      await page.goto(origin, { waitUntil: 'commit' });
      await expect.poll(() => transfers[0]?.bytes).toBe(50_000);
      resetEntry();
      await expect(
        page.locator('[data-home-glance-row], [data-home-glance-empty]').first()
      ).toBeVisible({ timeout: 25_000 });
      assert.equal(await page.getByText('Lody OSS 无法启动').count(), 0);
      assert.equal(transfers[0]?.reset, true);
      assert.ok(documentLoads >= 2 && documentLoads <= 3);
      assert.ok(transfers.some(({ status, complete }) => status === 200 && complete));
      if (emulateCachedFailure) {
        assert.ok(transfers.some(({ url, complete }) => complete && url.includes('?lody-retry=')));
      }
      return transfers;
    } finally {
      if (log)
        await writeFile(log, transfers.map((event) => JSON.stringify(event)).join('\n') + '\n');
      await browser?.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
}
