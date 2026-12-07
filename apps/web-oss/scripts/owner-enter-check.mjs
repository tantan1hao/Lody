import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const [distArg, proofArg, mode] = process.argv.slice(2);
assert.ok(distArg && proofArg, 'Usage: owner-enter-check.mjs DIST PROOF [--baseline]');
const root = resolve(import.meta.dirname, '../../..');
const dist = resolve(distArg);
const proof = resolve(proofArg);
const require = createRequire(join(root, 'packages/components/package.json'));
const { chromium, expect } = require('@playwright/test');
const importRepo = (name) =>
  import(pathToFileURL(require.resolve(name).replace(/\.cjs$/, '.js')).href);
const [{ LoroRepo }, { StreamsTransportAdapter }] = await Promise.all([
  importRepo('loro-repo'),
  importRepo('loro-repo/transport/streams'),
]);
const { LoroList, LoroMap, LoroText } = require('loro-crdt');
const html = await readFile(join(dist, 'index.html'), 'utf8');
const ref = /name="lody-commit" content="([^"]+)"/.exec(html)?.[1];
assert.ok(ref, 'Missing Web OSS build revision');
const workspace = 'lw_local';
const user = 'local:owner';
const machine = '00000000-0000-4000-8000-000000000010';
const session = '00000000-0000-4000-8000-000000000011';
const now = Date.now();
const updatedAt = new Date(now).toISOString();
const task = {
  id: 'flow:owner-linked',
  title: 'Synthetic owner conversation task',
  project: 'Lody',
  status: '进行中',
  sessionId: session,
  round: 2,
  talk: 'steer',
  updatedAt,
  note: 'Synthetic owner task details',
};
const unlinked = {
  ...task,
  id: 'flow:owner-headless',
  title: 'Synthetic headless task',
  sessionId: 'headless-worker',
  updatedAt: new Date(now - 60_000).toISOString(),
};
const tasks = [
  ...Array.from({ length: 8 }, (_, i) => ({
    id: `waiting-${i}`,
    title: `Synthetic decision ${i}`,
    status: '等长官',
    updatedAt,
  })),
  task,
  unlinked,
];
const message = 'Synthetic conversation loaded from Streams';
const wf = {
  card: 'owner-enter-check',
  project: 'Lody',
  title: 'Synthetic project work',
  status: 'running',
  tone: 'run',
  updatedAt: Math.floor(now / 1000),
};
// 桌面和手机都要有足够的项目行，概览容器才真的能纵向滚动；
// 返回原位置的断言不允许 0 滚动的空真。
const fillerProjects = Array.from({ length: 14 }, (_, i) => ({
  card: `owner-enter-filler-${i}`,
  project: `Filler domain ${i}`,
  title: `Filler project ${i}`,
  status: 'queued',
  tone: 'off',
  updatedAt: Math.floor(now / 1000) - 3600 - i,
}));

async function seed(repo, origin) {
  await repo.addTransport(
    'streams',
    new StreamsTransportAdapter({
      baseUrl: origin,
      bucketId: 'lody',
      metaStreamId: `${workspace}:meta`,
      docStreamId: (docId) => `${workspace}:s:${docId.slice('session-'.length)}`,
      auth: () => undefined,
      persistence: { mode: 'ephemeral' },
    })
  );
  await repo.upsertDocMeta(`machine-${machine}`, {
    id: machine,
    name: 'Synthetic execution machine',
    os: 'darwin',
    cliVersion: '0.0.0',
    ownerUserId: user,
    sessions: [session],
    brainTasks: JSON.stringify({ at: now, updatedAt, tasks }),
    wfBoard: { at: now, cards: [wf, ...fillerProjects], holds: [] },
  });
  const docId = `session-${session}`;
  await repo.upsertDocMeta(docId, {
    id: session,
    userId: user,
    machineId: machine,
    title: 'Synthetic owner conversation',
    cliType: 'builtin',
    agentType: 'codex',
    status: { type: 'idle' },
    lastMessageAt: now,
    createdAt: updatedAt,
    latestUserMsgId: 'synthetic-turn',
  });
  const lease = await repo.acquireDoc(docId);
  try {
    const { doc } = lease;
    doc.getMap('session').set('id', session);
    const turn = doc.getList('history').insertContainer(0, new LoroMap());
    for (const [key, value] of Object.entries({
      id: 'synthetic-turn',
      role: 'user',
      timestamp: updatedAt,
      userId: user,
      status: 'handled',
      finished: true,
      fileDiff: [],
    }))
      turn.set(key, value);
    const item = turn.setContainer('items', new LoroList()).insertContainer(0, new LoroMap());
    item.set('type', 'text');
    item.setContainer('text', new LoroText()).insert(0, message);
    doc.commit();
  } finally {
    await lease.release();
  }
  assert.ok((await repo.sync({ scope: 'full', docIds: [docId] })).ok);
}

await mkdir(proof, { recursive: true });
const fixture = await mkdtemp(join(proof, '.fixture-'));
const boardPath = join(fixture, 'board.json');
await writeFile(boardPath, JSON.stringify({ wfBoard: { at: now, cards: [], holds: [] } }));
const child = spawn('bash', ['scripts/dev-mobile-full.sh'], {
  cwd: root,
  env: {
    PATH: process.env.PATH,
    TMPDIR: fixture,
    LODY_BOARD_JSON: boardPath,
    LODY_DEV_ATTACH_CLIENT: '1',
    LODY_DEV_DIST_DIR: dist,
    LODY_DEV_LORO_BIN: join(root, 'packages/loro-streams-rpc/node_modules/.bin/loro'),
  },
  stdio: ['ignore', 'pipe', 'inherit'],
});
const closed = once(child, 'close');
let startup = '';
const ready = new Promise((resolveOrigin) => {
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    startup += chunk;
    const origin = /^mobile full entry: (http:\/\/127\.0\.0\.1:\d+)\r?$/m.exec(startup)?.[1];
    if (origin) resolveOrigin(origin);
  });
});
let origin;
let repo;
let browser;
let page;
const pageErrors = [];

async function openPage(phone, launchBrowser) {
  const context = await launchBrowser.newContext({
    viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 1000 },
    locale: 'zh-CN',
    isMobile: phone,
    hasTouch: phone,
    serviceWorkers: 'block',
  });
  await context.addInitScript(() => localStorage.setItem('lody-language', 'zh_CN'));
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
  );
  await context.routeWebSocket('**/*', (socket) => {
    if (new URL(socket.url()).host === new URL(origin).host) socket.connectToServer();
    else socket.close();
  });
  page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.setDefaultTimeout(8_000);
  await page.goto(origin, { waitUntil: 'commit' });
  await expect(supervisorEntry(phone)).toBeVisible({ timeout: 25_000 });
  return context;
}

const supervisorEntry = (phone) =>
  phone
    ? page.locator('[data-home-glance-row="run"]')
    : page.getByRole('button', { name: '监工', exact: true });
const row = (id) => page.locator(`[data-brain-task="${id}"]`);
const detail = (id) => page.locator(`[data-brain-task-detail="${id}"]`);
const screenshot = async (name) => {
  await page.screenshot({ path: join(proof, name + '.png'), animations: 'disabled' });
  await writeFile(join(proof, name + '.aria.txt'), await page.locator('body').ariaSnapshot());
};

const panel = () =>
  page.getByRole('dialog').filter({ has: page.locator('[data-brain-task-detail]') });
const model = () => page.getByRole('button', { name: '运行设置', exact: true });
const input = () => page.locator('[data-keyboard-nav="composer"]:visible');
const strip = () => page.locator(`[data-brain-owner-session-strip="${task.id}"]`);
const sessionPath = `/sessions/${session}`;
const click = (locator, phone) => (phone ? locator.tap() : locator.click());
const boardPosition = () =>
  page
    .locator('[data-scroll-restoration-id="jiangong-overview"]')
    .evaluate((el) => ({ x: el.scrollLeft, y: el.scrollTop }));

async function enter(source, phone, scenario) {
  await source.scrollIntoViewIfNeeded();
  await expect(source).toBeVisible();
  // 先把概览滚到一个明确的非零位置再记录：返回原位置的验收不许空真。
  // 滚动事件是异步派发的：滚完等事件送达再点击，确保恢复缓存
  // 真的记下了这个位置（对返回原位置的验收不许空真）。
  await page.evaluate(async () => {
    const el = document.querySelector('[data-scroll-restoration-id="jiangong-overview"]');
    el.scrollTop = Math.min(137, el.scrollHeight - el.clientHeight);
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  const position = await boardPosition();
  assert.ok(
    position.y > 0,
    `${scenario} (${phone ? 'phone' : 'desktop'}): overview has no scroll to restore`
  );
  const sourceURL = page.url();
  const point = await source.boundingBox();
  assert.ok(point && point.width > 0 && point.height > 0);
  const x = (Math.max(0, point.x) + Math.min(phone ? 390 : 1440, point.x + point.width)) / 2;
  const y = (Math.max(0, point.y) + Math.min(phone ? 844 : 1000, point.y + point.height)) / 2;
  assert.ok(
    await source.evaluate((el, [x, y]) => el.contains(document.elementFromPoint(x, y)), [x, y]),
    `${scenario}: entry is covered`
  );

  // Record the click and first usable frame in the same browser clock.
  await source.evaluate((el) => {
    window.ownerEntryTiming = new Promise((resolve) => {
      el.addEventListener(
        'click',
        () => {
          const start = performance.now();
          const marks = {};
          const mark = (key) => {
            if (marks[key] === undefined) marks[key] = Math.round(performance.now() - start);
          };
          const visible = (node) =>
            node?.getClientRects().length > 0 && !node.closest('[aria-hidden="true"]');
          const check = () => {
            const composer = [...document.querySelectorAll('[data-keyboard-nav="composer"]')].find(
              visible
            );
            const picker = [...document.querySelectorAll('button[aria-label="运行设置"]')].find(
              visible
            );
            const sessionId = /\/sessions\/([^/]+)$/.exec(location.pathname)?.[1];
            if (sessionId) mark('url');
            if (composer) mark('composerVisible');
            if (composer && !composer.disabled) mark('composerEnabled');
            if (picker) mark('pickerVisible');
            if (picker && !picker.disabled) mark('pickerEnabled');
            if (
              (sessionId && composer && !composer.disabled && picker && !picker.disabled) ||
              performance.now() - start > 5000
            ) {
              resolve({ sessionId, ms: Math.round(performance.now() - start), marks });
            } else requestAnimationFrame(check);
          };
          requestAnimationFrame(check);
        },
        { once: true }
      );
    });
  });
  if (phone) await page.touchscreen.tap(x, y);
  else await page.mouse.click(x, y);
  const timing = await page.evaluate(() =>
    Promise.race([
      window.ownerEntryTiming,
      new Promise((resolve) => setTimeout(() => resolve(null), 6000)),
    ])
  );
  assert.ok(timing, `${scenario}: no click reached the entry`);
  console.log('TIMING', phone ? 'phone' : 'desktop', scenario, JSON.stringify(timing.marks));
  await expect(page).toHaveURL(new RegExp(`${sessionPath}(?:\\?|$)`));
  await expect(panel()).toHaveCount(0);
  await expect(page.getByText(message, { exact: true })).toBeVisible();
  await expect(strip()).toContainText(task.title);
  await expect(strip()).toContainText('第 2 轮');
  await expect(strip()).toContainText(task.status);
  const evidence = {
    landed: 'session',
    session_id_matches: timing.sessionId === session,
    ms: timing.ms,
    has_input: await input().isVisible(),
    has_model_picker: await model().isVisible(),
  };
  assert.ok(
    evidence.session_id_matches &&
      evidence.has_input &&
      evidence.has_model_picker &&
      evidence.ms <= 1000,
    JSON.stringify({ scenario, phone, ...evidence })
  );
  const prefix = `${phone ? 'phone' : 'desktop'}-${scenario}`;
  await screenshot(prefix);

  if (scenario === 'board-row') {
    await click(strip(), phone);
    await expect(detail(task.id)).toContainText(task.note);
    await expect(detail(task.id).getByRole('textbox', { name: '带句话' })).toBeVisible();
    await screenshot(prefix + '-strip-detail');
    await click(panel().getByRole('button', { name: '关闭', exact: true }), phone);
    await expect(panel()).toHaveCount(0);
  }
  await click(page.getByRole('button', { name: '返回', exact: true }), phone);
  await expect(page).toHaveURL(sourceURL);
  await expect.poll(boardPosition).toEqual(position);
  if (scenario === 'detail-panel') {
    await expect(detail(task.id)).toBeVisible();
    await expect(source).toBeInViewport();
    await click(panel().getByRole('button', { name: '关闭', exact: true }), phone);
    await expect(panel()).toHaveCount(0);
  }
  console.log('PASS', prefix, evidence.ms + ' ms');
  return { ...evidence, back_returns: true };
}

async function checkViewport(phone, scenarios) {
  // 单进程 Chromium 里同一个浏览器起第二个 context 会坏（Connection
  // invalid）；每个视口各起一个浏览器，两种模式都稳。
  const viewportBrowser = await chromium.launch({
    headless: true,
    timeout: 15_000,
    args:
      process.env.VERIFY_LODY_SINGLE_PROCESS === '1'
        ? ['--single-process', '--no-zygote', '--disable-gpu', '--disable-software-rasterizer']
        : [],
  });
  const context = await openPage(phone, viewportBrowser);
  try {
    const width = phone ? 'phone' : 'desktop';
    const reads = [];
    page.on('response', (response) => {
      if (
        response.ok() &&
        response.request().method() === 'GET' &&
        decodeURIComponent(response.url()).includes(`${workspace}:s:${session}`)
      ) {
        reads.push(response.status());
      }
    });
    await click(supervisorEntry(phone), phone);
    await click(
      page.locator('[data-jg-project-tabs]').getByRole('button', { name: '主脑', exact: true }),
      phone
    );
    await expect(row(task.id)).toBeVisible();
    assert.equal(await page.evaluate(() => innerWidth), phone ? 390 : 1440);
    scenarios['board-row'][width] = await enter(row(task.id), phone, 'board-row');
    assert.ok(reads.length, 'The owner conversation body must load from Streams');
    const project = page.locator('li').filter({ has: page.locator('[data-jg-project="Lody"]') });
    scenarios['project-find-owner'][width] = await enter(
      project.getByRole('button', { name: '找负责人', exact: true }).first(),
      phone,
      'project-find-owner'
    );

    await click(row(unlinked.id), phone);
    await expect(detail(unlinked.id)).toContainText('这件事的负责人没有 Lody 会话，只能带话');
    await expect(panel().getByRole('button', { name: '打开负责人会话' })).toHaveCount(0);
    scenarios['no-session'] = { landed: 'detail', says_no_session: true };
    await screenshot(width + '-no-session');
    await click(panel().getByRole('button', { name: task.title, exact: true }), phone);
    scenarios['detail-panel'][width] = await enter(
      panel().getByRole('button', { name: '打开负责人会话', exact: true }),
      phone,
      'detail-panel'
    );

    if (phone) await click(page.getByRole('button', { name: '打开侧栏', exact: true }), phone);
    scenarios['sidebar-task'][width] = await enter(
      page.locator(`[data-sidebar-brain-task="${task.id}"]`),
      phone,
      'sidebar-task'
    );

    await click(row(task.id), phone);
    await expect(model()).toBeVisible();
    const sessionURL = new URL(page.url());
    await click(model(), phone);
    const modelRow = phone
      ? page.getByRole('button', { name: '模型', exact: true })
      : page.getByRole('menuitem', { name: /^模型/ });
    await expect(modelRow).toBeVisible();
    // 桌面的模型项是 Radix 子菜单：悬停展开；点击反而会把它收起。
    if (phone) await click(modelRow, phone);
    else await modelRow.hover();
    // codex 模型在界面里去掉 gpt- 前缀（acp-selector-options.ts formatModelLabel）。
    const miniOption = phone
      ? page.getByText('5.4-Mini', { exact: true })
      : page.getByRole('menuitem', { name: /5.4-Mini/ });
    await expect(miniOption).toBeVisible();
    await click(miniOption, phone);
    // 手机收起底部弹层，桌面收起下拉菜单；菜单开着时 Radix 会把触发按钮
    // 连同页面一起 aria-hidden，必须先关掉才能断言按钮文本。
    await page.keyboard.press('Escape');
    await expect(model()).toContainText('5.4-Mini');
    await screenshot(width + '-model-changed');
    const sent = `Synthetic owner message from ${width}`;
    await input().fill(sent);
    await click(page.getByRole('button', { name: '发送', exact: true }), phone);
    await expect(page.getByText(sent, { exact: true })).toBeVisible();
    // 合成环境不带执行机（LODY_DEV_ATTACH_CLIENT=1）。手机：turn 直接进
    // 会话，界面如实显示离线与重发；桌面：上一条 turn 还没被机器接走，这条
    // 进待发送队列（「接下来 N 条待发送」）。两种都是话被收下；向机器的
    // 投递由上线交付闸在真数据上验。
    if (phone) {
      const offline = page.getByRole('status').filter({ hasText: '没发出去' });
      await expect(offline).toBeVisible();
      await expect(offline).toContainText('连接不可用');
    } else {
      await expect(page.getByText(/待发送/).last()).toBeVisible();
    }
    await screenshot(width + '-conversation-message');

    // 返回监工页，再从侧栏「其他」分组里的会话行进这条会话（普通入口，
    // 不带主脑来源）：不出现主脑窄条。
    await click(page.getByRole('button', { name: '返回', exact: true }), phone);
    await expect(page).toHaveURL(/\/jiangong/);
    if (phone) await click(page.getByRole('button', { name: '打开侧栏', exact: true }), phone);
    await click(page.getByRole('button', { name: '其他', exact: true }), phone);
    const sessionRow = page.getByRole('link', {
      name: 'Synthetic owner conversation',
      exact: true,
    });
    await expect(sessionRow).toBeVisible({ timeout: 15_000 });
    await click(sessionRow, phone);
    await expect(input()).toBeVisible({ timeout: 15_000 });
    await expect(strip()).toHaveCount(0);
    await screenshot(width + '-ordinary-entry');
  } finally {
    await viewportBrowser.close().catch(() => undefined);
  }
}

try {
  origin = await Promise.race([
    ready,
    closed.then(([code, signal]) => {
      throw new Error(`Preview exited (${code ?? signal})\n${startup}`);
    }),
    delay(30_000, undefined, { ref: false }).then(() => {
      throw new Error(`Preview timed out\n${startup}`);
    }),
  ]);
  const [status, config, index] = await Promise.all(
    ['/session/status', '/.well-known/lody-oss.json', '/'].map(async (path) => {
      const response = await fetch(origin + path, {
        redirect: 'error',
        signal: AbortSignal.timeout(5_000),
      });
      assert.ok(response.ok, `${path} returned ${response.status}`);
      return response;
    })
  );
  assert.match(status.headers.get('content-type'), /^text\/plain/);
  assert.equal(await status.text(), 'ok');
  const configData = await config.json();
  assert.equal(configData.controlOrigin, origin);
  assert.equal(configData.workspace.id, workspace);
  assert.equal(configData.user.id, user);
  assert.equal(await index.text(), html);
  assert.ok(child.kill(0));
  console.log('Doctor OK', { ref, origin, pid: child.pid });
  repo = await LoroRepo.create({});
  await seed(repo, origin);
  if (mode === '--baseline') {
    browser = await chromium.launch({
      headless: true,
      timeout: 15_000,
      args:
        process.env.VERIFY_LODY_SINGLE_PROCESS === '1'
          ? ['--single-process', '--no-zygote', '--disable-gpu', '--disable-software-rasterizer']
          : [],
    });
    await openPage(true);
    await page.locator('[data-home-glance-row="run"]').tap();
    await expect(row(task.id)).toBeVisible();
    const source = page.url();
    await row(task.id).tap();
    await expect(detail(task.id)).toBeVisible();
    assert.equal(page.url(), source);
    await screenshot('baseline-board-row-phone');
    await writeFile(
      join(proof, 'baseline.json'),
      JSON.stringify({ ref, 'board-row-landed': 'detail' }) + '\n'
    );
  } else {
    const baseline = JSON.parse(await readFile(join(proof, 'baseline.json'), 'utf8'));
    assert.equal(baseline['board-row-landed'], 'detail');
    const scenarios = Object.fromEntries(
      ['board-row', 'project-find-owner', 'detail-panel', 'sidebar-task'].map((key) => [key, {}])
    );
    await checkViewport(true, scenarios);
    await checkViewport(false, scenarios);
    assert.deepEqual(pageErrors, []);
    await writeFile(
      join(proof, 'enter.json'),
      JSON.stringify({ ref, baseline, scenarios }, null, 2) + '\n'
    );
  }
  assert.deepEqual(pageErrors, []);
} catch (error) {
  if (page && !page.isClosed()) await screenshot('failure').catch(() => {});
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await repo?.destroy();
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  await closed;
  if (origin) await assert.rejects(() => fetch(origin, { signal: AbortSignal.timeout(2_000) }));
  await rm(fixture, { recursive: true, force: true });
  console.log('Cleanup OK');
}
