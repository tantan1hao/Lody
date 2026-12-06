#!/usr/bin/env node
// Phone archive entry acceptance: real browser, real coordinate taps.
// Verifies the archive page is reachable from the mobile home top bar, the
// sidebar drawer footer, the chat tab, and the jiangong page at 390x844,
// plus the desktop (1440) sidebar footer entry. Run against a fresh
// apps/web-oss build:
//   node apps/web-oss/scripts/phone-archive-check.mjs apps/web-oss/dist PROOF_DIR
// Exit code is the verdict. Screenshots land in PROOF_DIR at every step.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
const archivedTitleA = '已归档验收甲';
const archivedTitleB = '已归档验收乙';
const sessions = [
  { id: '00000000-0000-4000-8000-000000000011', title: '主脑', text: 'active main brain' },
  {
    id: '00000000-0000-4000-8000-000000000012',
    title: '进行中的对话',
    text: 'active conversation',
  },
  {
    id: '00000000-0000-4000-8000-000000000021',
    title: archivedTitleA,
    text: 'archived one',
    isArchived: true,
  },
  {
    id: '00000000-0000-4000-8000-000000000022',
    title: archivedTitleB,
    text: 'archived two',
    isArchived: true,
  },
];
const sessionStreamId = (id) => workspaceId + ':s:' + id;
const menuName = /^(Navigation Menu|导航菜单|导航选单)$/i;

const [distArg, proofArg] = process.argv.slice(2);
if (!distArg || !proofArg) {
  console.error('Usage: node apps/web-oss/scripts/phone-archive-check.mjs DIST PROOF_DIR');
  process.exit(2);
}
const dist = resolve(distArg);
const proof = resolve(proofArg);

async function startFixture({ board }) {
  const child = spawn('bash', ['scripts/dev-mobile-full.sh'], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      LODY_BOARD_JSON: board,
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
      const m = /^mobile full entry: (http:\/\/127\.0\.0\.1:\d+)\r?\n/m.exec(stdout);
      if (m) resolveReady(m[1]);
    });
  });
  const origin = await Promise.race([
    ready,
    closed.then(([code, signal]) => {
      throw new Error('Web fixture exited (' + (code ?? signal) + ')\n' + stdout + stderr);
    }),
    delay(30_000, undefined, { ref: false }).then(() => {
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
    const lastMessageAt = Date.now();
    const timestamp = new Date(lastMessageAt).toISOString();
    const docIds = sessions.map(({ id }) => 'session-' + id);
    await repo.upsertDocMeta('machine-' + machineId, {
      id: machineId,
      name: 'Synthetic archive-check machine',
      ownerUserId: userId,
      cliVersion: '0.0.0',
      os: 'darwin',
      sessions: sessions.map(({ id }) => id),
    });
    for (const { id, title, text, isArchived } of sessions) {
      const docId = 'session-' + id;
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
        isPinned: false,
        isArchived: !!isArchived,
        latestUserMsgId: id + '-turn',
      });
      const lease = await repo.acquireDoc(docId);
      try {
        const { doc } = lease;
        doc.getMap('session').set('id', id);
        const turn = doc.getList('history').insertContainer(0, new LoroMap());
        turn.set('id', id + '-turn');
        turn.set('role', 'user');
        turn.set('timestamp', timestamp);
        turn.set('userId', userId);
        turn.set('status', 'handled');
        turn.set('fileDiff', []);
        turn.set('finished', true);
        const item = turn.setContainer('items', new LoroList()).insertContainer(0, new LoroMap());
        item.set('type', 'text');
        item.setContainer('text', new LoroText()).insert(0, text);
        doc.commit();
      } finally {
        await lease.release();
      }
    }
    const report = await repo.sync({ scope: 'full', docIds });
    if (!report.ok) throw new Error('seed sync failed');
    console.log(
      '[seed] ' +
        sessions.length +
        ' sessions published (' +
        sessions.filter((s) => s.isArchived).length +
        ' archived)'
    );
  } finally {
    await repo.destroy();
  }
}

await mkdir(proof, { recursive: true });
const build = await readFile(join(dist, 'index.html'), 'utf8');
const dir = await mkdtemp(join(proof, '..', '.archive-check-'));
let fixture;
const shotNames = [];

try {
  const board = join(dir, 'board.json');
  await writeFile(board, JSON.stringify({ wfBoard: { at: Date.now(), cards: [], holds: [] } }));
  fixture = await startFixture({ board });
  const { origin, child } = fixture;
  const indexResponse = await fetch(origin + '/', { signal: AbortSignal.timeout(5000) });
  if ((await indexResponse.text()) !== build)
    throw new Error('fixture is not serving the given dist build');
  if (child.exitCode !== null) throw new Error('fixture exited early');
  await seedStreams(origin);

  const singleProcessArgs =
    process.env.VERIFY_LODY_SINGLE_PROCESS === '1'
      ? ['--single-process', '--no-zygote', '--disable-gpu', '--disable-software-rasterizer']
      : [];

  async function capture(page, name) {
    await page.screenshot({ path: join(proof, name + '.png'), timeout: 10_000 });
    shotNames.push(name);
    console.log('[shot]', name);
  }

  async function elementAtPoint(page, x, y) {
    return page.evaluate(
      ([px, py]) => {
        const el = document.elementFromPoint(px, py);
        if (!el) return 'none';
        const parts = [];
        let node = el;
        for (let i = 0; i < 4 && node; i++, node = node.parentElement) {
          parts.push(
            node.tagName +
              (node.getAttribute('aria-label') ? '[' + node.getAttribute('aria-label') + ']' : '') +
              ((node.textContent || '').trim()
                ? '{' + (node.textContent || '').trim().slice(0, 6) + '}'
                : '')
          );
        }
        return parts.join(' < ');
      },
      [x, y]
    );
  }

  // Drawer chrome slides in with a spring; a tap aimed at a moving control
  // can land beside it. Wait until the box stops moving.
  async function stableBox(page, locator, name) {
    let box = await locator.boundingBox();
    if (!box) throw new Error(name + ' has no bounding box');
    for (let i = 0; i < 40; i += 1) {
      await delay(150);
      const next = await locator.boundingBox();
      if (!next) throw new Error(name + ' lost its bounding box');
      if (Math.abs(next.x - box.x) < 1 && Math.abs(next.y - box.y) < 1) {
        box = next;
        break;
      }
      box = next;
    }
    return box;
  }

  // Coordinate tap: hit-testing goes through the browser, so a control
  // covered by another element never receives the tap.
  async function tapCenter(page, locator, name) {
    const box = await stableBox(page, locator, name);
    const x = Math.round(box.x + box.width / 2);
    const y = Math.round(box.y + box.height / 2);
    const hit = await elementAtPoint(page, x, y);
    console.log('[tap]', name, 'at (' + x + ',' + y + ')', 'element at point:', hit);
    await page.touchscreen.tap(x, y);
  }

  async function expectArchiveLoaded(page, step) {
    await expect
      .poll(() => page.url(), { timeout: 2_000, intervals: [100] })
      .toContain('/local/archive');
    await expect(page.getByText(archivedTitleA)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(archivedTitleB)).toBeVisible({ timeout: 15_000 });
    console.log('[ok]', step, '-> archive list shows archived session titles');
  }

  async function expectBackHome(page, step) {
    await page.goBack();
    await expect
      .poll(() => page.url(), { timeout: 10_000, intervals: [200] })
      .toContain('/local/chat');
    /* The returned home lands on the dashboard or the chat tab depending
       on the history entry's search params; both own the header menu. */
    const homeChrome = page
      .getByRole('button', { name: menuName })
      .filter({ visible: true })
      .first();
    await expect(homeChrome).toBeVisible({ timeout: 20_000 });
    const glance = page.locator('[data-home-glance-row], [data-home-glance-empty]').first();
    const chatListHeader = page.locator('header').getByRole('button', { name: '归档' }).first();
    await expect(glance.or(chatListHeader).first()).toBeVisible({ timeout: 20_000 });
    console.log('[ok]', step, '-> returned to home');
  }

  // One browser per section: single-process Chromium cannot serve a second
  // context after the first one closes.
  async function withSection(name, viewport, mobile, run) {
    const browser = await chromium.launch({
      headless: true,
      args: singleProcessArgs,
      timeout: 15_000,
    });
    let page;
    try {
      const context = await browser.newContext({
        locale: 'zh-CN',
        viewport,
        isMobile: mobile,
        hasTouch: mobile,
        serviceWorkers: 'block',
      });
      await context.route('**/*', (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
      );
      await context.routeWebSocket('**/*', (socket) => {
        if (new URL(socket.url()).host === new URL(origin).host) socket.connectToServer();
        else socket.close();
      });
      page = await context.newPage();
      page.setDefaultTimeout(15_000);
      await run(page);
    } catch (error) {
      await page
        ?.screenshot({ path: join(proof, 'failure-' + name + '.png'), timeout: 5_000 })
        .catch(() => {});
      throw error;
    } finally {
      await browser.close().catch(() => {});
    }
  }

  // ---- Mobile 390x844 -----------------------------------------------------
  await withSection('mobile', { width: 390, height: 844 }, true, async (page) => {
    await page.goto(origin, { waitUntil: 'commit', timeout: 15_000 });
    await expect(
      page.locator('[data-home-glance-row], [data-home-glance-empty]').first()
    ).toBeVisible({
      timeout: 25_000,
    });
    console.log('[boot] mobile home loaded', page.url());
    await capture(page, '01-mobile-home');

    // Entry 1: home top-bar archive icon.
    const topBarIcon = page.locator('header').getByRole('button', { name: '归档' }).first();
    await expect(topBarIcon).toBeVisible();
    await tapCenter(page, topBarIcon, 'home top-bar archive icon');
    await expectArchiveLoaded(page, 'home top-bar archive icon');
    await capture(page, '02-mobile-topbar-archive');
    await expectBackHome(page, 'home top-bar archive icon');
    await capture(page, '03-mobile-topbar-back-home');

    // Entry 2: chat tab top-bar archive icon. The dock's 对话 tab opens the
    // pinned main-brain session (mobile-patch-1202), so the Chat tab list
    // itself is reached through the More overlay's 对话 entry.
    const moreTab = page.getByRole('tab').filter({ hasText: '更多' }).first();
    await expect(moreTab).toBeVisible();
    await moreTab.click();
    const chatEntry = page.locator('[data-mobile-more-entry="chat"] > button').first();
    await expect(chatEntry).toBeVisible();
    await chatEntry.click();
    await expect(chatEntry).toBeHidden({ timeout: 5_000 });
    await expect(topBarIcon).toBeVisible();
    await capture(page, '04-mobile-chat-tab');
    await tapCenter(page, topBarIcon, 'chat-tab top-bar archive icon');
    await expectArchiveLoaded(page, 'chat-tab top-bar archive icon');
    await capture(page, '05-mobile-chat-tab-archive');
    await expectBackHome(page, 'chat-tab top-bar archive icon');

    // Entry 3: sidebar drawer footer archive icon.
    await page.getByRole('button', { name: menuName }).filter({ visible: true }).first().click();
    const sidebar = page.getByRole('dialog', { name: menuName });
    await expect(sidebar).toBeVisible();
    await capture(page, '06-mobile-drawer-open');
    const drawerArchive = sidebar.getByRole('button', { name: '归档', exact: true }).last();
    await expect(drawerArchive).toBeVisible();
    await tapCenter(page, drawerArchive, 'drawer footer archive icon');
    await expectArchiveLoaded(page, 'drawer footer archive icon');
    await expect(sidebar).toBeHidden({ timeout: 5_000 });
    console.log('[ok] drawer footer archive icon -> drawer collapsed');
    await capture(page, '07-mobile-drawer-archive');
    await expectBackHome(page, 'drawer footer archive icon');
    await capture(page, '08-mobile-drawer-back-home');

    // Entry 4: jiangong page reaches the drawer, then the archive.
    await page.goto(origin + '/local/jiangong', { waitUntil: 'commit', timeout: 15_000 });
    const jiangongTrigger = page.getByRole('button', { name: '打开侧栏' }).first();
    await expect(jiangongTrigger).toBeVisible({ timeout: 25_000 });
    await capture(page, '09-mobile-jiangong');
    await jiangongTrigger.click();
    await expect(sidebar).toBeVisible();
    await capture(page, '10-mobile-jiangong-drawer-open');
    await expect(drawerArchive).toBeVisible();
    await tapCenter(page, drawerArchive, 'jiangong drawer footer archive icon');
    await expectArchiveLoaded(page, 'jiangong drawer footer archive icon');
    await capture(page, '11-mobile-jiangong-archive');
    console.log('[ok] jiangong page -> drawer archive icon -> archive list');
  });

  // ---- Desktop 1440 -------------------------------------------------------
  await withSection('desktop', { width: 1440, height: 900 }, false, async (page) => {
    await page.goto(origin, { waitUntil: 'commit', timeout: 15_000 });
    const desktopArchive = page.getByRole('button', { name: '归档', exact: true }).last();
    await expect(desktopArchive).toBeVisible({ timeout: 25_000 });
    await capture(page, '12-desktop-home');
    const stable = await stableBox(page, desktopArchive, 'desktop sidebar footer archive icon');
    const x = Math.round(stable.x + stable.width / 2);
    const y = Math.round(stable.y + stable.height / 2);
    console.log(
      '[click] desktop sidebar footer archive icon at (' + x + ',' + y + ') element at point:',
      await elementAtPoint(page, x, y)
    );
    await page.mouse.click(x, y);
    await expectArchiveLoaded(page, 'desktop sidebar footer archive icon');
    await capture(page, '13-desktop-archive');
    console.log('[ok] desktop sidebar footer archive icon still opens the archive');
  });

  console.log('PHONE ARCHIVE CHECK PASSED: ' + shotNames.length + ' screenshots in ' + proof);
} catch (error) {
  console.error('PHONE ARCHIVE CHECK FAILED');
  console.error(error);
  process.exitCode = 1;
} finally {
  if (fixture) await fixture.stop();
  await rm(dir, { recursive: true, force: true });
}
