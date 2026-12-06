#!/usr/bin/env node
// Banner and archive-name acceptance. Real headless browser, real coordinates.
//   node apps/web-oss/scripts/banner-archive-names-check.mjs apps/web-oss/dist PROOF_DIR
// A release build fails this script: group names stay "已移除的本地项目", and the
// fixed bar covers the jiangong title and 「归档已结束」.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const root = resolve(dirname(process.argv[1] ?? '.'), '..', '..', '..');
const require = createRequire(join(root, 'packages/components/package.json'));
const { chromium, expect } = require('@playwright/test');

const workspaceId = 'lw_local';
const machineId = '00000000-0000-4000-8000-000000000010';
const userId = 'local:owner';
const presentProjectId = 'local-project-present';
const removedProjectA = 'local-project-removed-a';
const removedProjectB = 'local-project-removed-b';
const sessions = [
  {
    id: '00000000-0000-4000-8000-000000000011',
    title: '主脑',
    text: 'active main brain',
    lastMessageAt: 600,
  },
  {
    id: '00000000-0000-4000-8000-000000000021',
    title: '在册会话',
    text: 'present project',
    isArchived: true,
    lastMessageAt: 500,
    project: { kind: 'local', localProjectId: presentProjectId },
  },
  {
    id: '00000000-0000-4000-8000-000000000022',
    title: '已删甲会话',
    text: 'removed via repo name',
    isArchived: true,
    lastMessageAt: 400,
    project: {
      kind: 'local',
      localProjectId: removedProjectA,
      githubRepoFullName: 'team/已删甲',
    },
  },
  {
    id: '00000000-0000-4000-8000-000000000023',
    title: '已删乙会话',
    text: 'removed via workspace path',
    isArchived: true,
    lastMessageAt: 300,
    project: { kind: 'local', localProjectId: removedProjectB },
  },
  {
    id: '00000000-0000-4000-8000-000000000024',
    title: '无项目B',
    text: 'no project one',
    isArchived: true,
    lastMessageAt: 200,
  },
  {
    id: '00000000-0000-4000-8000-000000000025',
    title: '无项目A',
    text: 'no project two',
    isArchived: true,
    lastMessageAt: 100,
  },
];
const sessionStreamId = (id) => workspaceId + ':s:' + id;
const removedB = sessions[3];

const [distArg, proofArg] = process.argv.slice(2);
if (!distArg || !proofArg) {
  console.error(
    'Usage: node apps/web-oss/scripts/banner-archive-names-check.mjs DIST PROOF_DIR'
  );
  process.exit(2);
}
const dist = resolve(distArg);
const proof = resolve(proofArg);
const sessionChunk = (await readdir(join(dist, 'assets'))).find((name) =>
  name.startsWith('session-detail-')
);

async function startFixture({ board, probeDelayFile }) {
  const child = spawn('bash', ['scripts/dev-mobile-full.sh'], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      LODY_BOARD_JSON: board,
      LODY_DEV_PROBE_DELAY_FILE: probeDelayFile,
      LODY_DEV_ATTACH_CLIENT: '1',
      LODY_DEV_DIST_DIR: dist,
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
  const ready = new Promise((resolveReady) => {
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
      const matched = /^mobile full entry: (http:\/\/127\.0\.0\.1:\d+)\r?\n/m.exec(stdout);
      if (matched) resolveReady(matched[1]);
    });
  });
  const origin = await Promise.race([
    ready,
    closed.then(([code, signal]) => {
      throw new Error('Web fixture exited (' + (code ?? signal) + ')\n' + stdout + stderr);
    }),
    delay(30_000).then(() => {
      throw new Error('Web fixture startup timed out\n' + stdout + stderr);
    }),
  ]);
  console.log('[fixture] up', origin, 'pid', child.pid);
  return { origin, stop, child };
}

async function seedStreams(origin) {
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
        metaStreamId: workspaceId + ':meta',
        docStreamId: (docId) => sessionStreamId(docId.slice('session-'.length)),
        auth: () => undefined,
        persistence: { mode: 'ephemeral' },
      })
    );
    const timestamp = new Date().toISOString();
    await repo.upsertDocMeta('machine-' + machineId, {
      id: machineId,
      name: 'Synthetic banner-check machine',
      ownerUserId: userId,
      cliVersion: '0.0.0',
      os: 'darwin',
      sessions: sessions.map(({ id }) => id),
      localProjects: {
        [presentProjectId]: {
          id: presentProjectId,
          name: '在册项目',
          rootPath: '/work/在册项目',
          createdAtMs: 1,
        },
      },
      workspacePaths: {
        [removedB.id]: '/work/已删乙',
      },
    });
    for (const session of sessions) {
      const docId = 'session-' + session.id;
      await repo.upsertDocMeta(docId, {
        id: session.id,
        title: session.title,
        userId,
        machineId,
        lastMessageAt: session.lastMessageAt,
        createdAt: timestamp,
        cliType: 'builtin',
        agentType: 'claude',
        status: { type: 'idle' },
        isPinned: session.title === '主脑',
        isArchived: !!session.isArchived,
        latestUserMsgId: session.id + '-turn',
        ...(session.project ? { project: session.project } : {}),
      });
      const lease = await repo.acquireDoc(docId);
      try {
        const { doc } = lease;
        doc.getMap('session').set('id', session.id);
        const turn = doc.getList('history').insertContainer(0, new LoroMap());
        turn.set('id', session.id + '-turn');
        turn.set('role', 'user');
        turn.set('timestamp', timestamp);
        turn.set('userId', userId);
        turn.set('status', 'handled');
        turn.set('fileDiff', []);
        turn.set('finished', true);
        const item = turn.setContainer('items', new LoroList()).insertContainer(0, new LoroMap());
        item.set('type', 'text');
        item.setContainer('text', new LoroText()).insert(0, session.text);
        doc.commit();
      } finally {
        await lease.release();
      }
    }
    const report = await repo.sync({
      scope: 'full',
      docIds: sessions.map(({ id }) => 'session-' + id),
    });
    if (!report.ok) throw new Error('seed sync failed');
    console.log('[seed] archived sessions for three projects and two with no project');
  } finally {
    await repo.destroy();
  }
}

await mkdir(proof, { recursive: true });
const build = await readFile(join(dist, 'index.html'), 'utf8');
const dir = await mkdtemp(join(proof, '..', '.banner-check-'));
let fixture;
const shotNames = [];
let shotIndex = 0;

try {
  const board = join(dir, 'board.json');
  const probeDelayFile = join(dir, 'probe-delay-ms');
  await writeFile(board, JSON.stringify({ wfBoard: { at: Date.now(), cards: [], holds: [] } }));
  await writeFile(probeDelayFile, '0');
  fixture = await startFixture({ board, probeDelayFile });
  const { origin, child } = fixture;
  const indexResponse = await fetch(origin + '/', { signal: AbortSignal.timeout(5000) });
  if ((await indexResponse.text()) !== build) {
    throw new Error('fixture is not serving the given dist build');
  }
  if (child.exitCode !== null) throw new Error('fixture exited early');
  await seedStreams(origin);

  const singleProcessArgs =
    process.env.VERIFY_LODY_SINGLE_PROCESS === '1'
      ? ['--single-process', '--no-zygote', '--disable-gpu', '--disable-software-rasterizer']
      : [];

  async function capture(page, name) {
    shotIndex += 1;
    const file = String(shotIndex).padStart(2, '0') + '-' + name + '.png';
    await page.screenshot({ path: join(proof, file), timeout: 10_000 });
    shotNames.push(file);
    console.log('[shot]', file);
  }

  async function coveredAt(page, x, y) {
    return page.evaluate(
      ([px, py]) => {
        const el = document.elementFromPoint(px, py);
        if (!el) return 'none';
        const banner = el.closest('[data-slow-network-banner]');
        const label = el.getAttribute('aria-label') || '';
        const text = (el.textContent || '').trim().slice(0, 12);
        return (banner ? 'BANNER ' : '') + el.tagName + (label ? '[' + label + ']' : '') + '{' + text + '}';
      },
      [x, y]
    );
  }

  async function stableBox(page, locator, name) {
    let box = await locator.boundingBox();
    if (!box) throw new Error(name + ' has no bounding box');
    for (let i = 0; i < 20; i += 1) {
      await delay(100);
      const next = await locator.boundingBox();
      if (!next) throw new Error(name + ' lost its bounding box');
      if (Math.abs(next.x - box.x) < 1 && Math.abs(next.y - box.y) < 1) return next;
      box = next;
    }
    return box;
  }

  async function tapBox(page, box, name, mobile) {
    const x = Math.round(box.x + box.width / 2);
    const y = Math.round(box.y + box.height / 2);
    const hit = await coveredAt(page, x, y);
    console.log('[tap]', name, 'at (' + x + ',' + y + ')', hit);
    if (hit === 'none' || hit.startsWith('BANNER')) {
      throw new Error(name + ' is covered at (' + x + ',' + y + '): ' + hit);
    }
    if (mobile) await page.touchscreen.tap(x, y);
    else await page.mouse.click(x, y);
  }

  async function tapLocator(page, locator, name, mobile) {
    await tapBox(page, await stableBox(page, locator, name), name, mobile);
  }

  async function topButtonBox(page) {
    const box = await page.evaluate(() => {
      const nodes = [...document.querySelectorAll('button, [role="button"]')];
      let best = null;
      for (const el of nodes) {
        if (el.closest('[data-slow-network-banner]')) continue;
        const name = (el.getAttribute('aria-label') || '').trim();
        if (name === '归档') continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 8 || rect.height < 8 || rect.top > 160 || rect.bottom < 0) continue;
        if (
          !best ||
          rect.top < best.top - 1 ||
          (Math.abs(rect.top - best.top) < 1 && rect.left < best.left)
        ) {
          best = { x: rect.x, y: rect.y, width: rect.width, height: rect.height, top: rect.top, left: rect.left };
        }
      }
      return best;
    });
    if (!box) throw new Error('no top button');
    return box;
  }

  async function clearThrottle(cdp, options = {}) {
    await writeFile(probeDelayFile, '0');
    if (options.keepBandwidth) return;
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });
  }

  // 190 KB/s alone does not push the 1 KB probe past 1500 ms. The fixture
  // holds only that response for 1700 ms. The rest of the page stays at
  // 190 KB/s. The walkthrough's bar appeared because the probe was stuck
  // behind a large sync, not because 190 KB/s slowed 1 KB.
  async function armThrottle(cdp) {
    await writeFile(probeDelayFile, '1700');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: 190_000,
      uploadThroughput: 190_000,
    });
  }

  async function bannerCount(page) {
    const marked = await page.locator('[data-slow-network-banner]').count();
    if (marked > 0) return marked;
    return page.getByRole('status', { name: /网慢|Slow network/ }).count();
  }

  async function waitForBanner(page) {
    await expect.poll(() => bannerCount(page), { timeout: 25_000 }).toBeGreaterThan(0);
  }

  async function bannerBox(page) {
    const marked = page.locator('[data-slow-network-banner]');
    if ((await marked.count()) > 0) return marked.first().boundingBox();
    return page.getByRole('status', { name: /网慢|Slow network/ }).first().boundingBox();
  }

  async function assertNotCovered(page, target, name) {
    const banner = await bannerBox(page);
    const box = await target.boundingBox();
    if (!banner || !box) throw new Error(name + ' missing under the bar');
    if (banner.y + banner.height > box.y + 1) {
      throw new Error(name + ' is under the slow-network bar');
    }
  }

  async function showBannerAndMeasure(page, cdp, target, name) {
    const before = await target.boundingBox();
    if (!before) throw new Error(name + ' missing before the bar');
    await armThrottle(cdp);
    await waitForBanner(page);
    const after = await target.boundingBox();
    const banner = await bannerBox(page);
    if (!after || !banner) throw new Error(name + ' missing after the bar');
    const jump = after.y - before.y;
    console.log(
      '[jump]',
      name,
      'content +' + jump.toFixed(1) + 'px, bar ' + banner.height.toFixed(1) + 'px'
    );
    if (jump > banner.height + 2) {
      throw new Error(name + ' jumped ' + jump + 'px, bar is ' + banner.height + 'px');
    }
    if (banner.y + banner.height > after.y + 1) {
      throw new Error(name + ' is overlapped by the slow-network bar');
    }
    return banner.height;
  }

  async function timeBannerGone(page, cdp, target, name, keepBandwidth = false) {
    const before = await target.boundingBox();
    const banner = await bannerBox(page);
    if ((await bannerCount(page)) === 0) throw new Error(name + ' bar was already gone');
    const started = Date.now();
    await clearThrottle(cdp, keepBandwidth ? { keepBandwidth: true } : {});
    let gone = false;
    while (Date.now() - started <= 10_000) {
      if ((await bannerCount(page)) === 0) {
        gone = true;
        break;
      }
      await delay(200);
    }
    const elapsed = Date.now() - started;
    console.log('[recover]', name, gone ? 'gone in ' + elapsed + 'ms' : 'still up after ' + elapsed + 'ms');
    if (!gone) {
      const info = await page.evaluate(() =>
        performance
          .getEntriesByType('resource')
          .filter((entry) => entry.name.includes('lody-oss') || entry.name.includes('lodyProbe'))
          .map((entry) => ({
            ms: Math.round(entry.duration),
            queue: Math.round((entry.requestStart || 0) - (entry.fetchStart || 0)),
            wire:
              entry.requestStart > 0 ? Math.round(entry.responseEnd - entry.requestStart) : null,
          }))
      );
      console.log('[recover probes]', JSON.stringify(info));
      throw new Error(name + ' bar still visible after ' + elapsed + 'ms');
    }
    const after = await target.boundingBox();
    if (before && banner && after && before.y - after.y > banner.height + 2) {
      throw new Error(name + ' jumped more than the bar when it hid');
    }
  }

  async function openSection(width, height, mobile, run) {
    const browser = await chromium.launch({
      headless: true,
      args: singleProcessArgs,
      timeout: 20_000,
    });
    let page;
    try {
      const context = await browser.newContext({
        locale: 'zh-CN',
        viewport: { width, height },
        isMobile: mobile,
        hasTouch: mobile,
        serviceWorkers: 'block',
      });
      await context.addInitScript(() => {
        localStorage.setItem('lody-language', JSON.stringify('zh_CN'));
      });
      await context.route('**/*', (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
      );
      await context.routeWebSocket('**/*', (socket) => {
        if (new URL(socket.url()).host === new URL(origin).host) socket.connectToServer();
        else socket.close();
      });
      page = await context.newPage();
      page.setDefaultTimeout(20_000);
      const cdp = await context.newCDPSession(page);
      await cdp.send('Network.enable');
      await clearThrottle(cdp);
      await run(page, cdp);
    } catch (error) {
      await page
        ?.screenshot({
          path: join(proof, 'failure-' + width + '.png'),
          timeout: 5_000,
        })
        .catch(() => {});
      throw error;
    } finally {
      await browser.close().catch(() => {});
    }
  }

  async function checkSurfaces(page, cdp, mobile, tag) {
    const openRequests = new Map();
    const sockets = [];
    cdp.on('Network.requestWillBeSent', (event) => {
      openRequests.set(event.requestId, (event.request?.url ?? '').split('?')[0]);
    });
    cdp.on('Network.loadingFinished', (event) => openRequests.delete(event.requestId));
    cdp.on('Network.loadingFailed', (event) => openRequests.delete(event.requestId));
    cdp.on('Network.webSocketCreated', (event) => sockets.push(event.url));
    const jiangong = origin + '/local/jiangong';
    await page.goto(jiangong, { waitUntil: 'domcontentloaded', timeout: 40_000 });
    const title = page.getByRole('heading', { name: '监工' }).first();
    await expect(title).toBeVisible({ timeout: 25_000 });
    if (!mobile && sessionChunk) {
      await page.evaluate((src) => import(src), '/assets/' + sessionChunk);
    }
    await capture(page, tag + '-jiangong-clear');
    await showBannerAndMeasure(page, cdp, title, tag + ' jiangong title');
    await capture(page, tag + '-jiangong-slow');
    const back = page.getByRole('button', { name: '返回' }).first();
    const archiveFinished = page.getByRole('button', { name: '归档已结束' }).first();
    if (mobile) await expect(back).toBeVisible();
    await expect(archiveFinished).toBeVisible();
    await tapLocator(page, title, tag + ' jiangong title', mobile);
    await tapLocator(page, archiveFinished, tag + ' archive finished', mobile);
    if (mobile) {
      await tapLocator(page, back, tag + ' jiangong back', mobile);
      await expect
        .poll(() => page.url(), { timeout: 10_000 })
        .not.toContain('/jiangong');
    } else {
      await expect(back).toHaveCount(0);
      await tapBox(page, await topButtonBox(page), tag + ' jiangong top button', mobile);
    }
    console.log('[ok]', tag, 'jiangong title and archive button are hittable');

    await clearThrottle(cdp);
    await page.goto(jiangong, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    await expect(title).toBeVisible({ timeout: 25_000 });
    if (!mobile && sessionChunk) {
      await page.evaluate((src) => import(src), '/assets/' + sessionChunk);
    }
    await armThrottle(cdp);
    await waitForBanner(page);
    await timeBannerGone(page, cdp, title, tag + ' jiangong');
    await capture(page, tag + '-jiangong-recovered');

    if (mobile) {
      await page.goto(origin + '/', { waitUntil: 'domcontentloaded', timeout: 20_000 });
      const homeHeader = page.locator('header').first();
      await expect(homeHeader).toBeVisible({ timeout: 25_000 });
      await showBannerAndMeasure(page, cdp, homeHeader, tag + ' home header');
      await capture(page, tag + '-home-slow');
      await tapBox(page, await topButtonBox(page), tag + ' home top button', mobile);
      await page.keyboard.press('Escape').catch(() => {});
      await clearThrottle(cdp);
      console.log('[ok]', tag, 'home top button is hittable under the bar');

      await page.goto(origin + '/local/chat', { waitUntil: 'domcontentloaded', timeout: 20_000 });
      await expect(page.locator('header').first()).toBeVisible({ timeout: 25_000 });
      await showBannerAndMeasure(page, cdp, page.locator('header').first(), tag + ' chat header');
    } else {
      // A fresh desktop load fills the HTTP/1.1 pool, so the probe cannot
      // collect three slow samples. Latch on 监工, then move in this document.
      await armThrottle(cdp);
      await waitForBanner(page);
      await page.evaluate(() => {
        history.pushState(null, '', '/');
      });
      const homeMark = page.getByRole('heading').first();
      await expect(homeMark).toBeVisible({ timeout: 25_000 });
      await assertNotCovered(page, homeMark, tag + ' home header');
      await capture(page, tag + '-home-slow');
      await tapBox(page, await topButtonBox(page), tag + ' home top button', mobile);
      await page.keyboard.press('Escape').catch(() => {});
      console.log('[ok]', tag, 'home top button is hittable under the bar');

      await page.evaluate(() => {
        history.pushState(null, '', '/local/chat');
      });
      const chatMark = page.getByRole('heading').first();
      await expect(chatMark).toBeVisible({ timeout: 25_000 });
      await assertNotCovered(page, chatMark, tag + ' chat header');
    }
    await capture(page, tag + '-chat-slow');
    await tapBox(page, await topButtonBox(page), tag + ' chat top button', mobile);
    const chatTab = page.getByRole('tab', { name: '对话' });
    if ((await chatTab.count()) > 0) {
      await tapLocator(page, chatTab.first(), tag + ' chat tab', mobile);
      await delay(700);
      const chatTabHeader = page.locator('header:visible').first();
      await expect(chatTabHeader).toBeVisible({ timeout: 15_000 });
      const chatBanner = await bannerBox(page);
      const chatHeaderBox = await chatTabHeader.boundingBox();
      if (
        chatBanner &&
        chatHeaderBox &&
        chatBanner.y + chatBanner.height > chatHeaderBox.y + 1
      ) {
        throw new Error(tag + ' chat tab header is under the slow-network bar');
      }
      await capture(page, tag + '-chat-tab-slow');
    }
    console.log('[ok]', tag, 'chat tab is not covered');

    // A full load of the session page queues the probe until the 8s abort, so
    // the bar cannot latch there. The bar is already up. Stay in this document
    // and push the session URL so the same bar has to clear after recovery.
    const sessionPath = '/local/sessions/' + sessions[0].id;
    async function openSession() {
      await page.evaluate((path) => {
        history.pushState(null, '', path);
      }, sessionPath);
      await expect.poll(() => page.url(), { timeout: 10_000 }).toContain('/sessions/');
      try {
        await expect(page.getByText('active main brain')).toBeVisible({ timeout: 20_000 });
      } catch (error) {
        const text = await page.locator('body').innerText();
        console.log('[session text]', text.slice(0, 400).replaceAll('\n', ' | '));
        throw error;
      }
      const title = page.getByText('主脑', { exact: true }).locator('visible=true').first();
      await expect(title).toBeVisible({ timeout: 10_000 });
      return title;
    }
    const sessionTitle = await openSession();
    try {
      await waitForBanner(page);
    } catch (error) {
      const info = await page.evaluate(() => ({
        url: location.href,
        online: navigator.onLine,
        probes: performance
          .getEntriesByType('resource')
          .filter((entry) => entry.name.includes('lody-oss'))
          .map((entry) => Math.round(entry.duration)),
      }));
      console.log('[session debug]', JSON.stringify(info));
      throw error;
    }
    const sessionBanner = await bannerBox(page);
    const sessionBox = await sessionTitle.boundingBox();
    if (
      sessionBanner &&
      sessionBox &&
      sessionBanner.y + sessionBanner.height > sessionBox.y + 1
    ) {
      throw new Error(tag + ' session title is under the slow-network bar');
    }
    await capture(page, tag + '-session-slow');
    await tapLocator(page, sessionTitle, tag + ' session title', mobile);
    const sessionBack = page.getByRole('button', { name: '返回' }).first();
    if (await sessionBack.count()) {
      await tapLocator(page, sessionBack, tag + ' session back', mobile);
    } else {
      await tapBox(page, await topButtonBox(page), tag + ' session top button', mobile);
    }
    if (!page.url().includes('/sessions/')) {
      await openSession();
      await waitForBanner(page);
    }
    const sessionBody = page.getByText('active main brain');
    await expect.poll(() => page.url(), { timeout: 10_000 }).toContain('/sessions/');
    try {
      await timeBannerGone(page, cdp, sessionBody, tag + ' session');
    } catch (error) {
      console.log('[open]', JSON.stringify([...openRequests.values()]));
      console.log('[sockets]', JSON.stringify(sockets));
      throw error;
    }
    if (!page.url().includes('/sessions/')) {
      throw new Error(tag + ' left the session page before the bar cleared');
    }
    await capture(page, tag + '-session-recovered');

    await page.goto(origin + '/local/archive', { waitUntil: 'domcontentloaded', timeout: 20_000 });
    await expect(page.getByRole('heading', { name: '归档' })).toBeVisible({ timeout: 25_000 });
    await expect(page.getByRole('button', { name: /在册项目/ }).first()).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByRole('button', { name: /已删甲（已移除）/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /已删乙（已移除）/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /没有项目信息/ })).toHaveCount(1);
    await expect(page.getByText('已移除的本地项目')).toHaveCount(0);
    await expect(page.getByText('Removed local project')).toHaveCount(0);
    await expect(page.getByText('在册会话')).toBeVisible();
    await expect(page.getByText('无项目B')).toBeVisible();
    await expect(page.getByText('无项目A')).toBeVisible();
    const beforeSort = await page.locator('body').innerText();
    if (!(beforeSort.indexOf('无项目B') >= 0 && beforeSort.indexOf('无项目B') < beforeSort.indexOf('无项目A'))) {
      throw new Error('newest-first order is not 无项目B then 无项目A');
    }
    await capture(page, tag + '-archive-groups');

    const search = page.locator('input[aria-label="搜索归档"]');
    await tapLocator(page, search, tag + ' archive search', mobile);
    await page.keyboard.type('无项目B');
    await expect(page.getByText('无项目B')).toBeVisible();
    await expect(page.getByText('无项目A')).toHaveCount(0);
    await expect(page.getByText('已删甲会话')).toHaveCount(0);
    await capture(page, tag + '-archive-search');
    await search.fill('');
    await expect(page.getByText('无项目A')).toBeVisible();

    const sort = page.getByRole('button', { name: '最新优先' }).first();
    await tapLocator(page, sort, tag + ' archive sort', mobile);
    const titleSort = page.getByRole('menuitemradio', { name: '标题 A–Z' });
    await tapLocator(page, titleSort, tag + ' archive title sort', mobile);
    await expect
      .poll(async () => {
        const text = await page.locator('body').innerText();
        return text.indexOf('无项目A') < text.indexOf('无项目B');
      })
      .toBe(true);
    await capture(page, tag + '-archive-sorted');
    console.log('[ok]', tag, 'archive groups, search, and title sort');

    const archiveTitle = page.getByRole('heading', { name: '归档' });
    await showBannerAndMeasure(page, cdp, archiveTitle, tag + ' archive title');
    await capture(page, tag + '-archive-slow');
    await tapLocator(page, archiveTitle, tag + ' archive title', mobile);
    await tapBox(page, await topButtonBox(page), tag + ' archive top button', mobile);
    await page.keyboard.press('Escape').catch(() => {});
    await clearThrottle(cdp);
    console.log('[ok]', tag, 'archive title and top button are hittable');
  }

  await openSection(390, 844, true, (page, cdp) => checkSurfaces(page, cdp, true, 'phone'));
  await openSection(1440, 900, false, (page, cdp) => checkSurfaces(page, cdp, false, 'desktop'));

  console.log('BANNER ARCHIVE NAMES CHECK PASSED: ' + shotNames.length + ' screenshots in ' + proof);
} catch (error) {
  console.error('BANNER ARCHIVE NAMES CHECK FAILED');
  console.error(error);
  process.exitCode = 1;
} finally {
  if (fixture) await fixture.stop();
  await rm(dir, { recursive: true, force: true });
}
if (process.exitCode) process.exit(process.exitCode);
