import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(new URL('../../packages/components/package.json', import.meta.url));
const { chromium, expect } = require('@playwright/test');

const workspaceId = 'lw_local';
const machineId = '00000000-0000-4000-8000-000000000010';
const userId = 'local:owner';
const homeTasks = [
  { id: 'decide', title: '确认测试任务', status: '等长官' },
  { id: 'run', title: '执行测试任务', status: '进行中' },
];
const sessions = [
  {
    id: '00000000-0000-4000-8000-000000000011',
    title: '主脑',
    text: 'Synthetic main brain conversation history',
  },
  {
    id: '00000000-0000-4000-8000-000000000012',
    title: 'Cold-start secondary conversation',
    text: 'Synthetic secondary conversation history',
  },
];
const sessionStreamId = (id) => `${workspaceId}:s:${id}`;
export const runningFixture = {
  machineId,
  sessionId: sessions[0].id,
  turnId: 'cold-start-running-turn',
};

async function startFixture({ dist, board, assetEncoding }) {
  const base = process.env.WF_PORT_BASE;
  const child = spawn('bash', ['scripts/dev-mobile-full.sh'], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      WF_PORT_BASE: base ? String(Number(base) + 6) : '',
      LODY_BOARD_JSON: board,
      LODY_DEV_ATTACH_CLIENT: '1',
      LODY_DEV_DIST_DIR: resolve(dist),
      LODY_DEV_ASSET_ENCODING: assetEncoding ?? '',
      LODY_DEV_LORO_BIN: join(root, 'packages/loro-streams-rpc/node_modules/.bin/loro'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  const stop = async () => {
    child.kill('SIGTERM');
    await closed;
  };
  let stdout = '';
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
  });
  const ready = new Promise((resolveOrigin) => {
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
      const origin = /^mobile full entry: (http:\/\/127\.0\.0\.1:\d+)\r?\n/m.exec(stdout)?.[1];
      if (origin) resolveOrigin(origin);
    });
  });
  try {
    const origin = await Promise.race([
      ready,
      closed.then(([code, signal]) => {
        throw new Error(`Web fixture exited (${code ?? signal})\n${stdout}${stderr}`);
      }),
      delay(30_000, undefined, { ref: false }).then(() => {
        throw new Error(`Web fixture startup timed out\n${stdout}${stderr}`);
      }),
    ]);
    return { origin, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function seedStreams(origin, running, files) {
  // Resolve from components so the fixture and the production renderer use the same
  // versions. The CommonJS transport cannot load its ESM-only Streams dependency.
  const importRepo = (name) =>
    import(pathToFileURL(require.resolve(name).replace(/\.cjs$/, '.js')).href);
  const [{ LoroRepo }, { StreamsTransportAdapter }] = await Promise.all([
    importRepo('loro-repo'),
    importRepo('loro-repo/transport/streams'),
  ]);
  const { LoroList, LoroMap, LoroText } = require('loro-crdt');
  const repo = await LoroRepo.create({});
  try {
    await repo.addTransport(
      'streams',
      new StreamsTransportAdapter({
        baseUrl: origin,
        bucketId: 'lody',
        metaStreamId: `${workspaceId}:meta`,
        flockDocStreamId: (id) => id,
        docStreamId: (docId) => sessionStreamId(docId.slice('session-'.length)),
        auth: () => undefined,
        persistence: { mode: 'ephemeral' },
      })
    );
    const lastMessageAt = Date.now();
    const timestamp = new Date(lastMessageAt).toISOString();
    const docIds = sessions.map(({ id }) => `session-${id}`);
    await repo.upsertDocMeta(`machine-${machineId}`, {
      id: machineId,
      name: 'Synthetic cold-start machine',
      ownerUserId: userId,
      cliVersion: '0.0.0',
      os: 'darwin',
      sessions: sessions.map(({ id }) => id),
      brainTasks: { tasks: homeTasks.map((task) => ({ ...task, updatedAt: timestamp })) },
    });
    for (const { id, title, text } of sessions) {
      const docId = `session-${id}`;
      const messageId = `${id}-turn`;
      await repo.upsertDocMeta(docId, {
        id,
        title,
        userId,
        machineId,
        lastMessageAt,
        createdAt: timestamp,
        cliType: 'builtin',
        agentType: 'claude',
        status: { type: 'idle' },
        isPinned: title === '主脑',
        latestUserMsgId: messageId,
      });
      const lease = await repo.acquireDoc(docId);
      try {
        const { doc } = lease;
        doc.getMap('session').set('id', id);
        const turn = doc.getList('history').insertContainer(0, new LoroMap());
        turn.set('id', messageId);
        turn.set('role', 'user');
        turn.set('timestamp', timestamp);
        turn.set('userId', userId);
        turn.set('status', 'handled');
        turn.set('fileDiff', []);
        turn.set('finished', true);
        const item = turn.setContainer('items', new LoroList()).insertContainer(0, new LoroMap());
        item.set('type', 'text');
        item.setContainer('text', new LoroText()).insert(0, text);
        if (running && id === runningFixture.sessionId) {
          const assistant = doc.getList('history').insertContainer(1, new LoroMap());
          assistant.set('id', runningFixture.turnId);
          assistant.set('role', 'assistant');
          assistant.set('timestamp', timestamp);
          assistant.set('finished', false);
          assistant.set('fileDiff', []);
          assistant.setContainer('items', new LoroList());
        }
        doc.commit();
      } finally {
        await lease.release();
      }
    }
    const report = await repo.sync({ scope: 'full', docIds });
    assert.ok(report.ok, 'synthetic metadata and history must be published to Streams');
    if (files) {
      const indexId = `${workspaceId}:fi:${sessions[0].id}`;
      const index = await repo.openFlockDoc(indexId);
      index.flock.set(['cold-start-proof.txt'], true, lastMessageAt);
      index.flock.commit();
      await repo.flush();
      const reply = await index.syncOnce();
      assert.ok(reply.ok, 'synthetic file tree must be published to Streams');
      const persisted = await fetch(origin + '/ds/lody/' + encodeURIComponent(indexId), {
        signal: AbortSignal.timeout(5_000),
      });
      assert.ok(
        persisted.ok && (await persisted.arrayBuffer()).byteLength > 0,
        'synthetic file tree stream must contain the published data'
      );
    }
  } finally {
    await repo.destroy();
  }
}

function getSessionStreamId(url) {
  const path = decodeURIComponent(new URL(url).pathname);
  return /^\/ds\/lody\/([^/]+:s:[^/]+)(?:\/|$)/.exec(path)?.[1];
}

export async function withColdStartFixture(
  { dist, running = false, files = false, assetEncoding },
  drive
) {
  const dir = await mkdtemp(join(tmpdir(), 'lody-cold-start-sessions-'));
  try {
    // A null board disables the dev entry's local fallback session. The rows
    // observed by the browser must come through the real meta stream.
    const board = join(dir, 'board.json');
    await writeFile(board, 'null');
    const fixture = await startFixture({ dist, board, assetEncoding });
    try {
      await seedStreams(fixture.origin, running, files);
      return await drive(fixture.origin);
    } finally {
      await fixture.stop();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function assertColdStartSessionSubscription({ dist, bootAssets, entry, screenshot }) {
  return withColdStartFixture({ dist }, async (fixtureOrigin) => {
    const origin = 'https://lody-oss.test';
    const slug = 'hosted-fixture';
    const configPath = '/.well-known/lody-oss.json';
    let entryServed = false;
    let configRequestedBeforeEntry = false;
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext({
        locale: 'en-US',
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
        serviceWorkers: 'block',
      });
      assert.deepEqual(await context.storageState(), { cookies: [], origins: [] });
      // Keep a production-shaped HTTPS origin in the browser and use only the
      // isolated fixture for its responses. There is no local board to fall back to.
      await context.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();
        if (url.pathname === '/.well-known/lody-board.json') return route.fulfill({ status: 404 });
        // The HTTP relay buffers responses. Leave live subscriptions pending;
        // bootstrap and session history still read from the real Streams server.
        if (url.searchParams.get('live') === 'sse') return;
        if (url.pathname === configPath && !entryServed) configRequestedBeforeEntry = true;
        const response = await route.fetch({
          url: new URL(url.pathname + url.search, fixtureOrigin).href,
          maxRedirects: 0,
        });
        if (url.pathname === entry) entryServed = true;
        if (url.pathname !== configPath) return route.fulfill({ response });
        assert.equal(response.status(), 200);
        const config = await response.json();
        config.controlOrigin = origin;
        config.workspace.slug = slug;
        return route.fulfill({ response, json: config });
      });
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      await cdp.send('Network.enable');
      await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
      const assetRequests = new Map();
      const requestedStreams = [];
      const streamResponses = [];
      const pageErrors = [];
      page.on('pageerror', (error) => pageErrors.push(error.message));
      page.on('request', (request) => {
        const path = new URL(request.url()).pathname;
        if (bootAssets.includes(path)) assetRequests.set(path, (assetRequests.get(path) ?? 0) + 1);
        const streamId = getSessionStreamId(request.url());
        if (streamId) requestedStreams.push({ streamId, method: request.method() });
      });
      page.on('response', (response) => {
        const streamId = getSessionStreamId(response.url());
        if (streamId) {
          streamResponses.push({
            streamId,
            method: response.request().method(),
            status: response.status(),
          });
        }
      });
      await page.clock.install();
      const firstMetaSync = page.waitForEvent('console', {
        predicate: (message) =>
          message.text().includes('repo meta room first remote sync completed'),
        timeout: 20_000,
      });
      await Promise.all([page.goto(origin), firstMetaSync]);
      await expect(page).toHaveURL(`${origin}/${slug}/chat`);
      for (const task of homeTasks) {
        await expect(page.locator(`[data-home-glance-row="${task.id}"]`)).toContainText(task.title);
      }
      if (screenshot) await page.screenshot({ path: screenshot });
      assert.equal(
        configRequestedBeforeEntry,
        false,
        'only the app should request workspace configuration'
      );
      for (const path of bootAssets) {
        assert.equal(assetRequests.get(path), 1, `${path} must load once with HTTP cache disabled`);
      }

      // Advance past the old 10s eager-sync cooldown in both pre-click states.
      // Playwright controls the clock; Streams reads and responses still use real HTTP.
      await page.clock.runFor(12_000);
      const homeRequests = requestedStreams.slice();
      assert.deepEqual(homeRequests, [], 'home requested session streams before an open');
      const navigation = page.getByRole('button', { name: 'Navigation Menu', exact: true });
      await navigation.click();
      const sidebar = page.getByRole('dialog', { name: 'Navigation Menu', exact: true });
      const [mainBrain, second] = sessions;
      const mainBrainRow = sidebar.getByRole('button', { name: 'Main Brain', exact: true });
      await expect(mainBrainRow).toBeVisible();
      await sidebar.getByRole('button', { name: '其他', exact: true }).click();
      await expect(sidebar.getByRole('link', { name: second.title, exact: true })).toBeVisible();
      await page.clock.runFor(12_000);
      const sidebarRequests = requestedStreams.slice(homeRequests.length);
      assert.deepEqual(sidebarRequests, [], 'sidebar requested session streams before an open');

      const streamId = sessionStreamId(mainBrain.id);
      const sessionUrl = `${origin}/${slug}/sessions/${mainBrain.id}`;
      const history = page.getByText(mainBrain.text, { exact: true });
      try {
        await mainBrainRow.click();
        await expect(page).toHaveURL(sessionUrl);
        await expect(history).toBeVisible({ timeout: 20_000 });
        assert.ok(
          streamResponses.some(
            ({ streamId: id, method, status }) =>
              id === streamId && method === 'GET' && status >= 200 && status < 300
          ),
          'opening the session must successfully read its body stream'
        );
      } catch (error) {
        throw new Error(
          `Opening ${mainBrain.title} at ${page.url()} failed\n${JSON.stringify({ requestedStreams, streamResponses, pageErrors })}`,
          { cause: error }
        );
      }
      assert.deepEqual(
        [...new Set(requestedStreams.map((request) => request.streamId))],
        [streamId]
      );
      return {
        configRequestedBeforeEntry,
        homeRequests: homeRequests.length,
        sidebarRequests: sidebarRequests.length,
        openedRequests: requestedStreams,
        streamResponses,
        sessionUrl,
        visibleHistory: await history.textContent(),
      };
    } finally {
      await browser.close();
    }
  });
}

export async function measureColdStartFixture({
  dist,
  screenshot,
  firstTap = false,
  immediateTap = false,
  assetEncoding,
  gzipOnly = false,
}) {
  return withColdStartFixture({ dist, assetEncoding }, async (origin) => {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL('./scripts/cold-start-check.mjs', import.meta.url)), origin],
      {
        env: {
          PATH: process.env.PATH,
          LODY_COLD_START_LOCAL_ONLY: '1',
          VERIFY_LODY_SINGLE_PROCESS: process.env.VERIFY_LODY_SINGLE_PROCESS ?? '',
          LODY_COLD_START_SCREENSHOT: screenshot ?? '',
          LODY_COLD_START_FIRST_TAP: firstTap ? '1' : '',
          LODY_COLD_START_IMMEDIATE_TAP: immediateTap ? '1' : '',
          LODY_COLD_START_GZIP_ONLY: gzipOnly ? '1' : '',
          LODY_COLD_START_ARIA: screenshot && assetEncoding ? '1' : '',
        },
        stdio: ['ignore', 'pipe', 'inherit'],
        timeout: 60_000,
      }
    );
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
    });
    const [code] = await once(child, 'close');
    return { code, result: JSON.parse(stdout) };
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { code, result } = await measureColdStartFixture({
    dist: fileURLToPath(new URL('./dist', import.meta.url)),
    screenshot: process.env.LODY_COLD_START_SCREENSHOT,
  });
  console.log(JSON.stringify(result, null, 2));
  if (code !== 0 || result.home !== 'task-rows') process.exitCode = 1;
}
