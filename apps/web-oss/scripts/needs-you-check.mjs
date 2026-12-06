#!/usr/bin/env node
// 「要你处理 / 在跑」以主脑泳道为准的手机验收：真实构建产物 + 无头浏览器。
// 用法（从仓库根目录）：node apps/web-oss/scripts/needs-you-check.mjs DIST PROOF
// 合成数据：主脑台账（3 等长官，其中 1 条带 deadline 和 product；2 进行中；2 已完成；1 digest）
// 加旧流程看板 5 张「要你处理」旧卡、1 张在跑旧卡。断言三处数字一致；
// 再起一份没有台账的合成看板，断言三处回到旧逻辑的 5 和 1。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = process.cwd();
const require = createRequire(join(root, 'packages/components/package.json'));
const { chromium, expect } = require('@playwright/test');

const [distArg, proofArg] = process.argv.slice(2);
assert.ok(distArg && proofArg, 'Usage: needs-you-check.mjs DIST PROOF');
const dist = resolve(distArg);
const proof = resolve(proofArg);
const indexHtml = await readFile(join(dist, 'index.html'), 'utf8');
assert.ok(indexHtml.includes('lody-commit'), 'DIST must be a built web-oss bundle');
await mkdir(proof, { recursive: true });

const nowSec = Math.floor(Date.now() / 1000);
const nowIso = new Date().toISOString();

// 旧流程看板：5 张要你处理的旧卡 + 1 张在跑的旧卡。
const oldCards = [
  ...[1, 2, 3, 4, 5].map((n) => ({
    card: 'verify-1207-old-' + n,
    project: 'verify',
    owner: 'verify PM',
    title: '旧流程待处理 ' + n,
    status: 'needs_input',
    tone: 'wait',
    updatedAt: nowSec - n * 600,
  })),
  {
    card: 'verify-1207-old-run',
    project: 'verify',
    owner: 'verify PM',
    title: '旧流程在跑',
    status: 'running',
    tone: 'run',
    updatedAt: nowSec,
    lastOutputAt: nowSec,
  },
];

// 主脑台账：3 等长官（1 条带 deadline 和 product）、2 进行中、2 已完成、1 digest。
const brainLedger = {
  updatedAt: nowIso,
  at: Date.now(),
  tasks: [
    {
      id: 'ask-deadline',
      title: '今晚的发布窗口要不要等张老师',
      status: '等长官',
      kind: 'ask',
      deadline: '12-07 16:00',
      note: '他只在手机上看，回是或否就行',
      product: '/scratch/report.html',
      updatedAt: nowIso,
    },
    { id: 'ask-plain', title: '备用机器先给谁', status: '等长官', kind: 'ask', updatedAt: nowIso },
    { id: 'result-desk', title: '桌面版结果等点头', status: '等长官', kind: 'result', updatedAt: nowIso },
    { id: 'run-alpha', title: '在跑的第一件', status: '进行中', updatedAt: nowIso },
    { id: 'run-beta', title: '在跑的第二件', status: '进行中', updatedAt: nowIso },
    { id: 'done-1', title: '做完的第一件', status: '已完成', updatedAt: new Date(Date.now() - 3600_000).toISOString() },
    { id: 'done-2', title: '做完的第二件', status: '已完成', updatedAt: new Date(Date.now() - 3600_000).toISOString() },
    { id: 'digest-night', title: '每晚汇总', status: '已完成', kind: 'digest', updatedAt: nowIso },
  ],
};

function boardFile(withBrain) {
  const file = {
    wfBoard: { at: Date.now(), cards: oldCards, holds: [], seedSessions: true },
  };
  if (withBrain) file.brainTasks = brainLedger;
  return file;
}

async function startFixture({ dist, board }) {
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
        throw new Error('Web fixture exited (' + (code ?? signal) + ')\n' + stdout + stderr);
      }),
      delay(40_000, undefined, { ref: false }).then(() => {
        throw new Error('Web fixture startup timed out\n' + stdout + stderr);
      }),
    ]);
    console.log('fixture up:', origin, 'launcher PID', child.pid);
    return { origin, stop, child };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function doctor(fixture) {
  const { origin, child } = fixture;
  assert.equal(child.exitCode, null);
  assert.ok(child.kill(0), 'Verification launcher must be live');
  const [status, config, index] = await Promise.all([
    fetch(origin + '/session/status', { redirect: 'error', signal: AbortSignal.timeout(3000) }),
    fetch(origin + '/.well-known/lody-oss.json', { redirect: 'error', signal: AbortSignal.timeout(3000) }),
    fetch(origin + '/', { redirect: 'error', signal: AbortSignal.timeout(3000) }),
  ]);
  assert.equal(status.status, 200);
  assert.equal(await status.text(), 'ok');
  const meta = await config.json();
  assert.equal(meta.workspace.id, 'lw_local');
  assert.ok((await index.text()).length > 0);
  console.log('Doctor OK', { origin, pid: child.pid, workspace: meta.workspace.id });
}

const menuName = /^(Navigation Menu|导航菜单|导航选单)$/i;
const results = [];
const logs = [];

function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' · ' + detail : ''));
  assert.ok(ok, name + (detail ? ' · ' + detail : ''));
}

async function capture(page, name) {
  await page.screenshot({ path: join(proof, name + '.png'), timeout: 8000, fullPage: false });
  await writeFile(join(proof, name + '.aria.txt'), await page.locator('body').ariaSnapshot());
}

async function openSidebar(page) {
  const sidebar = page.getByRole('dialog', { name: menuName });
  if (await sidebar.isVisible()) return sidebar;
  await page.getByRole('button', { name: menuName }).filter({ visible: true }).first().click();
  await expect(sidebar).toBeVisible({ timeout: 8000 });
  return sidebar;
}

async function sidebarBrainCounts(sidebar) {
  const counts = {};
  for (const group of ['attention', 'running']) {
    const section = sidebar.locator('[data-sidebar-brain-group="' + group + '"]');
    await expect(section).toBeVisible({ timeout: 8000 });
    counts[group] = await section.locator('[data-sidebar-brain-task]').count();
  }
  return counts;
}

async function sidebarSessionCounts(sidebar) {
  // 旧逻辑的组是会话行（web 上是锚点）；数每组里的会话链接。
  const counts = {};
  for (const [group, label] of [
    ['attention', '要你处理'],
    ['running', '在跑'],
  ]) {
    const section = sidebar.getByRole('region', { name: new RegExp('^' + label + '$') });
    await expect(section).toBeVisible({ timeout: 8000 });
    counts[group] = await section.locator('a[href*="/sessions/"]').count();
  }
  return counts;
}

async function assertHome(page, decide, run) {
  const decideRow = page.locator('[data-home-glance-row="decide"]');
  await expect(decideRow).toBeVisible({ timeout: 25_000 });
  await expect(decideRow).toContainText('要你定 ' + decide, { timeout: 15_000 });
  const runRow = page.locator('[data-home-glance-row="run"]');
  await expect(runRow).toContainText('在跑 ' + run);
}

async function assertJiangong(page, attention, running) {
  const overview = page.locator('[data-jg-overview]');
  await expect(overview).toBeVisible({ timeout: 20_000 });
  const values = [];
  for (let i = 0; i < 2; i++) values.push(await overview.locator('strong').nth(i).textContent());
  check('监工页顶上「要你处理」的数字', values[0]?.trim() === String(attention), '要你处理 ' + values[0]);
  check('监工页顶上「在跑」的数字', values[1]?.trim() === String(running), '在跑 ' + values[1]);
}

// 沙箱里 Chromium 需要单进程模式（同 verify-lody 的 phone.mjs）；沙箱外默认即可。
// 单进程模式一个浏览器只开一个 context：每个批次单独起一个浏览器。
const browserArgs =
  process.env.VERIFY_LODY_SINGLE_PROCESS === '1'
    ? ['--single-process', '--no-zygote', '--disable-gpu', '--disable-software-rasterizer']
    : [];

async function runInBrowser(viewport, fn) {
  const browser = await chromium.launch({ headless: true, args: browserArgs, timeout: 15_000 });
  const context = await browser.newContext({
    locale: 'zh-CN',
    serviceWorkers: 'block',
    ...viewport,
  });
  const origin = runInBrowser.origin;
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
  );
  await context.routeWebSocket('**/*', (socket) => {
    if (new URL(socket.url()).host === new URL(origin).host) socket.connectToServer();
    else socket.close();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  try {
    await fn(page);
  } catch (error) {
    await page
      .screenshot({ path: join(proof, 'failure.png'), timeout: 5000 })
      .catch(() => undefined);
    await writeFile(join(proof, 'failure.aria.txt'), await page.locator('body').ariaSnapshot().catch(() => '')).catch(
      () => undefined
    );
    throw error;
  } finally {
    await browser.close();
  }
}

const dir = await mkdtemp(join(proof, '..', '.needs-you-fixture-'));
let fixture;
try {
  // —— 第一份合成数据：带主脑台账 ——
  const boardA = join(dir, 'board-with-brain.json');
  await writeFile(boardA, JSON.stringify(boardFile(true)));
  fixture = await startFixture({ dist, board: boardA });
  await doctor(fixture);
  runInBrowser.origin = fixture.origin;

  // 手机 390×844：首页 + 侧栏抽屉
  await runInBrowser({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }, async (page) => {
    page.setDefaultTimeout(15_000);
    await page.goto(fixture.origin, { waitUntil: 'commit', timeout: 20_000 });
    await assertHome(page, 3, 2);

    const items = page.locator('[data-needs-you-item]');
    check('首页逐行列出等长官的事（3 条）', (await items.count()) === 3, String(await items.count()));
    const first = items.first();
    await expect(first).toContainText('今晚的发布窗口要不要等张老师');
    await expect(first).toContainText('期限 12-07 16:00');
    await expect(first).toContainText('成品在哪：/scratch/report.html');
    const titles = [];
    for (let i = 0; i < 3; i++) titles.push(await items.nth(i).textContent());
    check(
      '首页三件标题都在',
      ['今晚的发布窗口要不要等张老师', '备用机器先给谁', '桌面版结果等点头'].every((t) =>
        titles.some((text) => (text ?? '').includes(t))
      ),
      titles.map((t) => (t ?? '').slice(0, 14)).join(' | ')
    );
    check('带 deadline 的排第一', (await items.nth(0).getAttribute('data-needs-you-item')) === 'ask-deadline');
    const bodyText = (await page.locator('body').textContent()) ?? '';
    check(
      '首页没有「没有要你处理」的空话',
      !/没有要你看的|没有要你处理的|没有需要你处理|现在没有要你处理的事|Nothing needs you/i.test(bodyText)
    );
    await capture(page, 'home-mobile');

    const sidebar = await openSidebar(page);
    const brainCounts = await sidebarBrainCounts(sidebar);
    check('侧栏「要你处理」条数', brainCounts.attention === 3, String(brainCounts.attention));
    check('侧栏「在跑」条数', brainCounts.running === 2, String(brainCounts.running));
    await expect(
      sidebar.locator('[data-sidebar-brain-group="attention"] [data-sidebar-brain-task="ask-deadline"]')
    ).toContainText('期限 12-07 16:00');
    await capture(page, 'sidebar-mobile');
  });

  // 手机 390×844：监工页
  await runInBrowser({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }, async (jpage) => {
    jpage.setDefaultTimeout(15_000);
    await jpage.goto(fixture.origin + '/local/jiangong', { waitUntil: 'commit', timeout: 20_000 });
    await assertJiangong(jpage, 3, 2);

    const laneList = jpage.locator('[data-brain-lane-list]');
    await expect(laneList).toBeVisible();
    const listBox = await laneList.boundingBox();
    check('主脑泳道在手机宽度竖排', Boolean(listBox && listBox.width <= 390), JSON.stringify(listBox));
    const noHorizontalScroll = await laneList.evaluate((node) => node.scrollWidth <= node.clientWidth + 1);
    check('主脑泳道不用横向滑', noHorizontalScroll);
    const laneTitles = laneList.locator('[data-brain-task] span.truncate');
    const titleCount = await laneTitles.count();
    const inWidth = await laneTitles.evaluateAll((nodes) =>
      nodes.every((node) => {
        const rect = node.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= 390;
      })
    );
    check('主脑泳道每一行标题都在视口宽度以内', titleCount >= 6 && inWidth, 'titles: ' + titleCount);
    const visibleInFirstScreen = await laneList.locator('[data-brain-task]').evaluateAll(
      (nodes) =>
        nodes.filter((node) => {
          const rect = node.getBoundingClientRect();
          return rect.top >= 0 && rect.bottom <= 844;
        }).length
    );
    check('主脑泳道一屏至少 3 件', visibleInFirstScreen >= 3, String(visibleInFirstScreen));
    const laneText = (await jpage.locator('[data-brain-lane]').textContent()) ?? '';
    check('每晚汇总排在泳道最后', laneText.indexOf('每晚汇总') > laneText.indexOf('在跑的第二件'));
    await capture(jpage, 'jiangong-mobile');
  });

  // 桌面 1440：侧栏 + 监工页
  await runInBrowser({ viewport: { width: 1440, height: 900 } }, async (dpage) => {
    await dpage.goto(fixture.origin, { waitUntil: 'commit', timeout: 20_000 });
    await expect(dpage.locator('[data-sidebar-brain-group="attention"]').first()).toBeVisible({ timeout: 25_000 });
    const dAttention = await dpage.locator('[data-sidebar-brain-group="attention"] [data-sidebar-brain-task]').count();
    const dRunning = await dpage.locator('[data-sidebar-brain-group="running"] [data-sidebar-brain-task]').count();
    check('桌面侧栏「要你处理」条数', dAttention === 3, String(dAttention));
    check('桌面侧栏「在跑」条数', dRunning === 2, String(dRunning));
    await capture(dpage, 'home-desktop');
    await dpage.goto(fixture.origin + '/local/jiangong', { waitUntil: 'commit', timeout: 20_000 });
    await assertJiangong(dpage, 3, 2);
    await capture(dpage, 'jiangong-desktop');
  });

  await fixture.stop();
  await assert.rejects(fetch(fixture.origin, { signal: AbortSignal.timeout(3000) }));
  fixture = null;
  logs.push('brain fixture stopped');

  // —— 第二份合成数据：拿掉主脑台账，三处回到旧逻辑 ——
  const boardB = join(dir, 'board-no-brain.json');
  await writeFile(boardB, JSON.stringify(boardFile(false)));
  fixture = await startFixture({ dist, board: boardB });
  await doctor(fixture);
  runInBrowser.origin = fixture.origin;

  await runInBrowser({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }, async (fpage) => {
    fpage.setDefaultTimeout(15_000);
    await fpage.goto(fixture.origin, { waitUntil: 'commit', timeout: 20_000 });
    await assertHome(fpage, 5, 1);
    check('拿掉台账后首页不逐行列主脑条目', (await fpage.locator('[data-needs-you-item]').count()) === 0);
    await capture(fpage, 'fallback-home-mobile');

    const fSidebar = await openSidebar(fpage);
    const fallbackSidebar = await sidebarSessionCounts(fSidebar);
    check('拿掉台账后侧栏「要你处理」回到 5', fallbackSidebar.attention === 5, JSON.stringify(fallbackSidebar));
    check('拿掉台账后侧栏「在跑」回到 1', fallbackSidebar.running === 1);
    await capture(fpage, 'fallback-sidebar-mobile');
  });

  await runInBrowser({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }, async (fjpage) => {
    fjpage.setDefaultTimeout(15_000);
    await fjpage.goto(fixture.origin + '/local/jiangong', { waitUntil: 'commit', timeout: 20_000 });
    await assertJiangong(fjpage, 5, 1);
    check('拿掉台账后监工页不显示主脑泳道', (await fjpage.locator('[data-brain-lane]').count()) === 0);
    await capture(fjpage, 'fallback-jiangong-mobile');
  });
  logs.push('fallback fixture verified');
} catch (error) {
  results.push({ name: 'run', ok: false, detail: String(error) });
  throw error;
} finally {
  await writeFile(
    join(proof, 'run.json'),
    JSON.stringify({ results, logs, at: new Date().toISOString() }, null, 2)
  );
  try {
    if (fixture) {
      await fixture.stop();
      console.log('Cleanup OK: launcher exited');
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
console.log('needs-you-check passed: ' + results.length + ' checks');
