#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '../../..');
const require = createRequire(join(root, 'packages/components/package.json'));
const { chromium, expect } = require('@playwright/test');
const run = promisify(execFile);
const importRepo = (id) => import(pathToFileURL(require.resolve(id).replace(/\.cjs$/, '.js')).href);
const [{ LoroRepo }, { StreamsTransportAdapter }] = await Promise.all([
  importRepo('loro-repo'),
  importRepo('loro-repo/transport/streams'),
]);
const { LoroList, LoroMap, LoroText } = require('loro-crdt');
const [distArg, proofArg] = process.argv.slice(2);
assert.ok(distArg && proofArg, 'Usage: sidebar-worth-check.mjs DIST PROOF');
const dist = resolve(distArg);
const proof = resolve(proofArg);
const indexHtml = await readFile(join(dist, 'index.html'), 'utf8');
const commit = /name="lody-commit" content="([^"]+)"/.exec(indexHtml)?.[1];
assert.ok(commit, 'DIST must be a built web-oss bundle');

const workspaceId = 'lw_local';
const machineId = '00000000-0000-4000-8000-000000000010';
const userId = 'local:owner';
const now = Date.now();
const createdAt = new Date(now - 3600_000).toISOString();
const sessionId = (n) => '42730000-0000-4000-8000-' + String(n).padStart(12, '0');
const titleText = '核对发布前的移动会话侧栏与逐项验收报告';
const labels = ['要你处理', '在跑', '刚交付', '其他'];
const list = (count, build) => Array.from({ length: count }, (_, i) => build(i));
const personal = ['主脑', '产品讨论的后续问题', '最后一行的会话正文'].map((title, i) => ({
  id: i === 0 ? 'local-main-brain' : sessionId(i + 1),
  title,
  lastMessageAt: now - i * 1000,
}));
const card = (n, title, status) => ({
  id: sessionId(n),
  title,
  lastMessageAt: now - n * 1000,
  wf: {
    card: 'sample-1207-' + n,
    title,
    status,
    project: 'sample',
    role: '工程师',
    updatedAt: Math.floor(now / 1000) - n,
  },
});
const attention = list(3, (i) => card(10 + i, '需要确认的动作 ' + i, 'needs_input'));
const running = list(14, (i) => card(20 + i, '正在推进的任务 ' + i, 'running'));
const delivered = list(24, (i) =>
  card(40 + i, titleText + ' ' + String(i + 1).padStart(2, '0'), 'pass')
);
const report = card(70, '独立验收报告', 'pass');
report.wf = {
  ...report.wf,
  card: delivered[0].wf.card + '-rv',
  of: delivered[0].wf.card,
  kind: '验收',
};
const participated = [delivered[0], delivered[1]];
for (const session of participated) {
  session.lastComposerSendAt = session.lastMessageAt - 1000;
  session.lastReadAt = session.lastComposerSendAt;
}
for (const session of running.slice(0, 4)) session.hasAutomaticUserTurn = true;
const sessions = [...personal, ...attention, ...running, ...delivered, report];
assert.equal(sessions.length, 45);
const expectedDots = [...personal, ...attention, ...participated].map(({ id }) => id);
const board = {
  wfBoard: { at: now, cards: [], holds: [] },
  brainTasks: {
    at: now,
    updatedAt: new Date(now).toISOString(),
    tasks: [...attention, ...running].map(({ id, title, wf }) => ({
      id,
      title,
      sessionId: id,
      status: wf.status === 'running' ? '进行中' : '等长官',
      kind: 'result',
      updatedAt: new Date(wf.updatedAt * 1000).toISOString(),
    })),
  },
};

async function startFixture(boardPath) {
  const child = spawn('bash', ['scripts/dev-mobile-full.sh'], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      LODY_BOARD_JSON: boardPath,
      LODY_DEV_ATTACH_CLIENT: '1',
      LODY_DEV_DIST_DIR: dist,
      LODY_DEV_LORO_BIN: join(root, 'packages/loro-streams-rpc/node_modules/.bin/loro'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let origin;
  let output = '';
  const onOutput = (chunk) => {
    output += chunk;
    origin ??= /^mobile full entry: (http:\/\/127\.0\.0\.1:\d+)\r?$/m.exec(output)?.[1];
  };
  child.stdout.setEncoding('utf8').on('data', onOutput);
  child.stderr.setEncoding('utf8').on('data', onOutput);
  const closed = once(child, 'close');
  const stop = async () => {
    child.kill('SIGTERM');
    await closed;
    await writeFile(join(proof, 'fixture.log'), output);
  };
  try {
    await expect
      .poll(() => origin ?? (child.exitCode !== null ? output : ''), {
        timeout: 30_000,
      })
      .toMatch(/^http:\/\/127\.0\.0\.1:/);
    assert.ok(child.kill(0));
    const [status, config, index] = await Promise.all(
      ['/session/status', '/.well-known/lody-oss.json', '/'].map((path) =>
        fetch(origin + path, { redirect: 'error', signal: AbortSignal.timeout(3000) })
      )
    );
    assert.equal(status.status, 200);
    assert.match(status.headers.get('content-type'), /^text\/plain/);
    assert.equal(await status.text(), 'ok');
    const meta = await config.json();
    assert.equal(meta.controlOrigin, origin);
    assert.equal(meta.workspace.id, workspaceId);
    assert.equal(meta.user.id, userId);
    assert.equal(await index.text(), indexHtml);
    console.log('Doctor OK', { origin, launcher: child.pid, commit, workspaceId });
    return { origin, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

const docId = (id) => 'session-' + id;
const streamId = (id) => workspaceId + ':s:' + id;

async function openRepo(origin) {
  const repo = await LoroRepo.create({});
  await repo.addTransport(
    'streams',
    new StreamsTransportAdapter({
      baseUrl: origin,
      bucketId: 'lody',
      metaStreamId: workspaceId + ':meta',
      docStreamId: (id) => streamId(id.slice('session-'.length)),
      auth: () => undefined,
      persistence: { mode: 'ephemeral' },
    })
  );
  return repo;
}

async function appendTurn(repo, id, { turnId, role, text, at, userTurnId }) {
  const lease = await repo.acquireDoc(docId(id));
  try {
    const { doc } = lease;
    doc.getMap('session').set('id', id);
    const history = doc.getList('history');
    if (userTurnId) {
      const index = history
        .toJSON()
        .findIndex((entry) => entry.id === userTurnId && entry.role === 'user');
      assert.ok(index >= 0, 'CLI turn must be durable before publishing an assistant reply');
      history.get(index).set('status', 'handled');
    }
    const turn = history.insertContainer(history.length, new LoroMap());
    if (userTurnId) turn.set('userTurnId', userTurnId);
    turn.set('id', turnId);
    turn.set('role', role);
    turn.set('timestamp', new Date(at).toISOString());
    if (role === 'user') turn.set('userId', userId);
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

async function sync(repo, ids) {
  const result = await repo.sync({ scope: 'full', docIds: ids.map(docId) });
  assert.ok(result.ok, 'Synthetic history and metadata published to Streams');
}

const firstReply = (session) => '已完成核对 · ' + session.title;

async function seed(repo) {
  await repo.upsertDocMeta('machine-' + machineId, {
    id: machineId,
    name: 'Synthetic sidebar workspace',
    ownerUserId: userId,
    cliVersion: '0.0.0',
    os: 'darwin',
    sessions: sessions.map(({ id }) => id),
  });
  for (const { hasAutomaticUserTurn, ...session } of sessions) {
    const { id, lastMessageAt } = session;
    await repo.upsertDocMeta(docId(id), {
      ...session,
      userId,
      machineId,
      createdAt,
      cliType: 'builtin',
      agentType: 'claude',
      status: { type: 'idle' },
      isPinned: id === personal[0].id,
    });
    if (hasAutomaticUserTurn) {
      await appendTurn(repo, id, {
        turnId: id + '-automatic',
        role: 'user',
        text: '流程自动派发 · ' + session.title,
        at: lastMessageAt - 1000,
      });
    }
    await appendTurn(repo, id, {
      turnId: id + '-reply',
      role: 'assistant',
      text: firstReply(session),
      at: lastMessageAt,
    });
  }
  await sync(
    repo,
    sessions.map(({ id }) => id)
  );
  console.log(
    'Seeded',
    sessions.length,
    'sessions, including 4 automatic turns with role=user and the workspace owner ID'
  );
}

const menuName = /^(Navigation Menu|导航菜单|导航选单)$/i;
const titleSelector = '[data-sidebar-session-title]';
const viewportSelector = '.lody-sidebar-viewport';
const rowSelector =
  '[data-sidebar-updated-id], [data-sidebar-brain-task], [data-main-brain-drop-target]';
const dotSelector =
  '[data-sidebar-unread-dot], [data-session-row-indicator] > span.rounded-full.bg-primary';
const discussion = (page) => page.getByRole('dialog', { name: /^(讨论|Discussion)$/ });
const row = (sidebar, id) =>
  sidebar.locator(`[data-sidebar-updated-id="${id}"], [data-sidebar-brain-task="${id}"]`);

async function capture(page, name) {
  await page.screenshot({ path: join(proof, name + '.png'), timeout: 8000 });
  await writeFile(join(proof, name + '.aria.txt'), await page.locator('body').ariaSnapshot());
}

async function openSidebar(page, mobile) {
  const sidebar = mobile ? page.getByRole('dialog', { name: menuName }) : page;
  if (mobile && !(await sidebar.isVisible())) {
    await page.getByRole('button', { name: menuName }).filter({ visible: true }).first().click();
    await expect(sidebar).toBeVisible();
  }
  await expect(sidebar.getByRole('region', { name: labels[0], exact: true })).toBeVisible();
  return sidebar;
}

async function scroll(viewport, position) {
  await viewport.evaluate(async (element, target) => {
    element.scrollTop = target;
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  }, position);
}

async function scan(sidebar) {
  const viewport = sidebar.locator(viewportSelector).first();
  const mounted = new Map();
  const { height, end } = await viewport.evaluate((el) => ({
    height: el.clientHeight,
    end: el.scrollHeight - el.clientHeight,
  }));
  assert.ok(height >= 200, 'Sidebar must have a usable viewport');
  for (let y = 0; ; y = Math.min(y + Math.floor(height / 2), end)) {
    await scroll(viewport, y);
    for (const entry of await sidebar.locator(rowSelector).evaluateAll(
      (rows, dots) =>
        rows.map((el) => ({
          id: el.dataset.sidebarUpdatedId || el.dataset.sidebarBrainTask || 'main-brain',
          group: el.closest('section[aria-label]')?.getAttribute('aria-label') ?? '主脑',
          dot: Boolean(el.querySelector(dots)),
          title:
            el.querySelector('[data-sidebar-session-title]')?.textContent ??
            el.querySelector('a[aria-label]')?.getAttribute('aria-label') ??
            el.innerText,
          actions: Array.from(el.querySelectorAll('a:not([aria-label]), button'))
            .filter((action) => /^(验收报告|交付会话|找负责人)$/.test(action.textContent.trim()))
            .map((action) => action.textContent.trim()),
        })),
      dotSelector
    )) {
      mounted.set(entry.id, entry);
    }
    if (y >= end) break;
  }
  assert.ok(
    mounted.has('main-brain') && !mounted.has(personal[0].id),
    'The pinned main brain counts once and must not also be in the workflow list'
  );
  return new Map(
    [...mounted].map(([id, entry]) => [id === 'main-brain' ? personal[0].id : id, entry])
  );
}

async function assertDots(sidebar, expected, name) {
  const groups = await sidebar
    .locator('section[aria-label]')
    .evaluateAll(
      (sections, names) =>
        sections
          .map((el) => el.getAttribute('aria-label'))
          .filter((label) => names.includes(label)),
      labels
    );
  assert.deepEqual(groups, labels, name + ' group order');
  const all = await scan(sidebar);
  assert.deepEqual([...all.keys()].sort(), sessions.map(({ id }) => id).sort(), name + ' row IDs');
  const dots = [...all]
    .filter(([, row]) => row.dot)
    .map(([id]) => id)
    .sort();
  await writeFile(
    join(proof, name + '.json'),
    JSON.stringify({ commit, rows: [...all], dots }, null, 2)
  );
  console.log(name, all.size + ' rows', dots.length + ' unread', dots);
  assert.deepEqual(dots, [...expected].sort(), name + ' unread IDs');
}

async function tapAtCenter(page, locator) {
  const point = await locator.evaluate((el) => {
    const { left, top, width, height, right, bottom } = el.getBoundingClientRect();
    const x = left + width / 2;
    const y = top + height / 2;
    const hit = document.elementFromPoint(x, y);
    return {
      x,
      y,
      fullyOnScreen: left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight,
      hit: el === hit || el.contains(hit),
      hitClass: hit?.className?.toString(),
    };
  });
  assert.ok(point.fullyOnScreen && point.hit, JSON.stringify(point));
  await page.touchscreen.tap(point.x, point.y);
}

async function verifyTitle(sidebar, session) {
  const target = row(sidebar, session.id);
  const title = target.locator(titleSelector);
  const metrics = await title.evaluate((el) => {
    const text = el.firstChild;
    const bounds = el.getBoundingClientRect();
    const range = document.createRange();
    const lines = new Set();
    let visibleHan = 0;
    for (let i = 0; i < text.length; i++) {
      range.setStart(text, i);
      range.setEnd(text, i + 1);
      const rect = range.getBoundingClientRect();
      const inside =
        rect.width > 0 &&
        rect.left >= bounds.left - 1 &&
        rect.right <= bounds.right + 1 &&
        rect.top >= bounds.top - 1 &&
        rect.bottom <= bounds.bottom + 1;
      if (!inside) continue;
      lines.add(Math.round(rect.top));
      if (/\p{Script=Han}/u.test(text.data[i])) visibleHan++;
    }
    return { visibleHan, lines: lines.size };
  });
  assert.ok(metrics.visibleHan >= 14, session.title + ' ' + JSON.stringify(metrics));
  const actions = [
    target.getByText(/^(验收报告|交付会话)$/),
    target.getByRole('button', { name: '找负责人' }),
  ];
  for (const action of actions) {
    const box = await action.boundingBox();
    assert.ok(
      box && box.height >= 44 && box.width >= 44,
      session.title + ' action ' + JSON.stringify(box)
    );
  }
  return { id: session.id, ...metrics };
}

async function returnHome(page) {
  await discussion(page)
    .getByRole('button', { name: /^(返回|Back)$/ })
    .click();
  await expect(discussion(page)).toBeHidden();
}

async function openSession(page, sidebar, session) {
  const link = row(sidebar, session.id);
  const control = link.locator('a').first();
  if (await control.count()) await control.click();
  else await link.click();
  await expect(page).toHaveURL(new RegExp('/sessions/' + session.id + '$'));
  await expect(page.getByText(firstReply(session), { exact: true })).toBeVisible({
    timeout: 20_000,
  });
}

async function publishReply(repo, session, text, after, userTurnId) {
  const at = Math.max(Date.now(), after + 1);
  await appendTurn(repo, session.id, {
    turnId: session.id + '-follow-up',
    role: 'assistant',
    text,
    at,
    userTurnId,
  });
  await repo.upsertDocMeta(docId(session.id), { lastMessageAt: at });
  await sync(repo, [session.id]);
}

async function runCliSend(origin, dir, repo, session) {
  const cliRoot = join(root, 'apps/cli');
  const { build } = createRequire(join(cliRoot, 'package.json'))('esbuild');
  const { createDevBuildOptions } = await import(
    pathToFileURL(join(cliRoot, 'scripts/dev-build.mjs')).href
  );
  const entry = join(dir, 'cli', 'index.mjs');
  await mkdir(join(dir, 'cli'));
  await symlink(join(cliRoot, 'node_modules'), join(dir, 'cli', 'node_modules'));
  await build({
    ...createDevBuildOptions(),
    entryPoints: {
      index: join(cliRoot, 'src/index.ts'),
      responder: join(root, 'packages/loro-streams-rpc/src/index.ts'),
    },
    outdir: join(dir, 'cli'),
    outExtension: { '.js': '.mjs' },
    sourcemap: false,
  });
  const { LoroStreamsMachineRpcServer, createLoroStreamsJsonStreamClient } = await import(
    pathToFileURL(join(dir, 'cli', 'responder.mjs')).href
  );
  let arrived;
  let reply;
  const replyText = '合成工人回复了命令行发送';
  const responder = new LoroStreamsMachineRpcServer({
    workspaceId,
    machineId,
    logger: { debug() {}, info() {}, warn() {} },
    streamClient: createLoroStreamsJsonStreamClient({
      bucketId: 'lody',
      baseUrl: origin,
      getToken: async () => '',
      liveMode: 'long-poll',
    }),
    getMachineStatus: async () => ({ type: 'machine/status_response', success: true, machineId }),
    dispatchSessionTurn: async (request) => {
      arrived = request;
      reply = (async () => {
        try {
          await sync(repo, [session.id]);
          await publishReply(
            repo,
            session,
            replyText,
            Date.parse(request.timestamp),
            request.userTurnId
          );
        } catch (error) {
          return error;
        }
      })();
      return {
        type: 'session/dispatch-turn_response',
        sessionId: request.sessionId,
        userTurnId: request.userTurnId,
        accepted: true,
        disposition: 'accepted',
      };
    },
  });
  try {
    await responder.start();
    const prompt = '从命令行提交给另一张合成卡';
    const { stdout } = await run(
      process.execPath,
      [
        entry,
        'session',
        'chat',
        session.id,
        '--prompt',
        prompt,
        '--json',
        '--wait',
        '--timeout',
        '20',
      ],
      {
        cwd: dir,
        timeout: 45_000,
        env: {
          PATH: process.env.PATH,
          LODY_PLATFORM: 'self-hosted',
          LODY_OSS_CONTROL_URL: origin,
          LODY_DATA_DIR: join(dir, 'cli-data'),
        },
      }
    );
    const replyError = await reply;
    if (replyError) throw replyError;
    const parsed = JSON.parse(
      stdout
        .trim()
        .split(/\r?\n/)
        .findLast((line) => line.startsWith('{'))
    );
    assert.equal(parsed.ok, true);
    assert.ok(
      JSON.stringify(parsed.content).includes(replyText),
      'CLI --wait received the assistant reply'
    );
    assert.equal(parsed.sessionId, session.id);
    assert.equal(arrived?.sessionId, session.id);
    assert.equal(arrived?.inputConfig.prompt, prompt);
    await writeFile(join(proof, 'cli-dispatch.json'), JSON.stringify(parsed, null, 2));
  } finally {
    responder.stop();
  }
}

async function verifyComposer(page, sidebar, viewport, repo, fixture, dir, dots) {
  const uiCard = running[0];
  const cliCard = running[1];
  await scroll(viewport, 0);
  await openSession(page, sidebar, uiCard);
  await expect(page.getByText('流程自动派发 · ' + uiCard.title, { exact: true })).toBeVisible();
  const input = page.getByRole('combobox', { name: /^(消息|Message)$/ });
  const text = '请从界面输入框核对这一张合成卡';
  await input.fill(text);
  const send = discussion(page).getByRole('button', { name: '插话给工人' });
  await expect(send).toBeEnabled();
  await send.click();
  await expect(input).toBeEmpty();
  await capture(page, 'phone-composer-sent');
  await returnHome(page);

  const getSessionMeta = async (session) => (await repo.getDocMeta(docId(session.id)))?.meta;
  await expect
    .poll(
      async () => {
        await sync(repo, [uiCard.id]);
        return (await getSessionMeta(uiCard))?.lastComposerSendAt ?? 0;
      },
      { timeout: 20_000 }
    )
    .toBeGreaterThan(uiCard.lastMessageAt);
  const { lastComposerSendAt } = await getSessionMeta(uiCard);
  const machineRoom = 'machine-' + machineId;
  const machine = (await repo.getDocMeta(machineRoom))?.meta;
  const command = Object.entries(machine ?? {})
    .filter(([key]) => key.startsWith('wfCmd:'))
    .find(([, value]) => JSON.parse(value).text === text);
  assert.ok(command, 'The UI submission must reach the workflow command stream');
  const [commandKey, raw] = command;
  const request = JSON.parse(raw);
  assert.equal(request.card, uiCard.wf.card);
  assert.equal(request.from, 'chat');
  await repo.upsertDocMeta(machineRoom, {
    [commandKey.replace('wfCmd:', 'wfCmdDone:')]: JSON.stringify({
      ok: true,
      msg: '合成工人已收到',
    }),
  });
  await sync(repo, [uiCard.id]);

  await runCliSend(fixture.origin, dir, repo, cliCard);
  await sync(repo, [cliCard.id]);
  assert.equal((await getSessionMeta(cliCard)).lastComposerSendAt, undefined);
  await publishReply(repo, uiCard, '合成工人回复了界面发送', lastComposerSendAt);
  await page.reload({ waitUntil: 'commit' });
  await openSidebar(page, true);
  await sidebar.getByRole('button', { name: '其他', exact: true }).click();
  await scroll(viewport, 0);
  await expect(row(sidebar, uiCard.id).locator(dotSelector)).toHaveCount(1, { timeout: 20_000 });
  await expect(row(sidebar, cliCard.id).locator(dotSelector)).toHaveCount(0);
  await capture(page, 'phone-composer-vs-cli');
  await assertDots(sidebar, [...dots, uiCard.id], 'phone-after-composer-and-cli');
}

async function newBrowser(origin, mobile, drive) {
  const args =
    process.env.VERIFY_LODY_SINGLE_PROCESS === '1'
      ? ['--single-process', '--no-zygote', '--disable-gpu', '--disable-software-rasterizer']
      : [];
  const browser = await chromium.launch({ headless: true, args, timeout: 15_000 });
  const context = await browser.newContext({
    locale: 'zh-CN',
    viewport: { width: mobile ? 390 : 1440, height: 844 },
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
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const messages = [];
  page.on('pageerror', (error) => messages.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') messages.push(message.text());
  });
  try {
    await page.goto(origin, { waitUntil: 'commit', timeout: 15_000 });
    if (mobile) {
      await expect(
        page.locator('[data-home-glance-row], [data-home-glance-empty]').first()
      ).toBeVisible({
        timeout: 25_000,
      });
    }
    await drive(page);
  } catch (error) {
    await capture(page, mobile ? 'phone-failure' : 'desktop-failure').catch(() => undefined);
    throw error;
  } finally {
    await writeFile(
      join(proof, mobile ? 'phone-console.log' : 'desktop-console.log'),
      messages.join('\n')
    );
    await browser.close();
  }
}

await mkdir(proof, { recursive: true });
const dir = await mkdtemp(join(proof, '.fixture-'));
let fixture;
let repo;
try {
  const boardPath = join(dir, 'board.json');
  await writeFile(boardPath, JSON.stringify(board));
  fixture = await startFixture(boardPath);
  repo = await openRepo(fixture.origin);
  await seed(repo);

  await newBrowser(fixture.origin, false, async (page) => {
    const sidebar = await openSidebar(page, false);
    await sidebar.getByRole('button', { name: '其他', exact: true }).click();
    await capture(page, 'desktop-1440');
    await assertDots(sidebar, expectedDots, 'desktop-45-8');
  });

  await newBrowser(fixture.origin, true, async (page) => {
    const sidebar = await openSidebar(page, true);
    const viewport = sidebar.locator(viewportSelector).first();
    const other = sidebar.getByRole('button', { name: '其他', exact: true });
    await scroll(viewport, 0);
    await capture(page, 'phone-drawer-top');
    await scroll(viewport, 100000);
    await capture(page, 'phone-bottom-collapsed');
    await tapAtCenter(page, other);
    await expect(other).toHaveAttribute('aria-expanded', 'true');
    await capture(page, 'phone-bottom-open');
    await scroll(viewport, 100000);
    const last = sidebar
      .getByRole('region', { name: '其他', exact: true })
      .locator('[data-sidebar-updated-id]')
      .last();
    await expect(last).toHaveAttribute('data-sidebar-updated-id', report.id);
    await capture(page, 'phone-last-row');
    await tapAtCenter(page, last.locator('a').first());
    await expect(page).toHaveURL(new RegExp('/sessions/' + report.id + '$'));
    await expect(page.getByText(firstReply(report), { exact: true })).toBeVisible();
    await capture(page, 'phone-last-row-opened');
    await returnHome(page);
    await openSidebar(page, true);
    await assertDots(sidebar, expectedDots, 'phone-45-8');

    await openSidebar(page, true);
    await scroll(viewport, 0);
    await openSession(page, sidebar, attention[0]);
    await capture(page, 'phone-unread-opened');
    await returnHome(page);
    await openSidebar(page, true);
    const remainingDots = expectedDots.filter((id) => id !== attention[0].id);
    await assertDots(sidebar, remainingDots, 'phone-45-7');
    await scroll(viewport, 0);
    await capture(page, 'phone-after-reading');
    await verifyComposer(page, sidebar, viewport, repo, fixture, dir, remainingDots);

    // Scroll the virtual list so every delivered row is measured.
    const measured = new Map();
    const end = await viewport.evaluate((el) => el.scrollHeight - el.clientHeight);
    for (let y = 0; y <= end; y = Math.min(y + 250, end)) {
      await scroll(viewport, y);
      for (const session of delivered) {
        if (!measured.has(session.id) && (await row(sidebar, session.id).count())) {
          measured.set(session.id, await verifyTitle(sidebar, session));
        }
      }
      if (y === end) break;
    }
    assert.equal(measured.size, delivered.length, 'Every delivered title is measured');
    await writeFile(
      join(proof, 'phone-title-metrics.json'),
      JSON.stringify([...measured.values()], null, 2)
    );
    const deliveredSection = sidebar.getByRole('region', { name: '刚交付', exact: true });
    await deliveredSection.getByText('刚交付', { exact: true }).scrollIntoViewIfNeeded();
    const first = row(sidebar, delivered[0].id);
    await expect(first).toBeVisible();
    const reportLink = first.getByText('验收报告', { exact: true });
    await reportLink.scrollIntoViewIfNeeded();
    await first.scrollIntoViewIfNeeded();
    await expect(first).toBeInViewport({ ratio: 1 });
    await capture(page, 'phone-delivered-actions');
    await tapAtCenter(page, reportLink);
    await expect(page).toHaveURL(new RegExp('/sessions/' + report.id + '$'));
    await expect(page.getByText(firstReply(report), { exact: true })).toBeVisible();
    await capture(page, 'phone-report-opened');
    await returnHome(page);
    await openSidebar(page, true);
    await deliveredSection.getByText('刚交付', { exact: true }).scrollIntoViewIfNeeded();
    const owner = first.getByRole('button', { name: '找负责人' });
    await owner.scrollIntoViewIfNeeded();
    await tapAtCenter(page, owner);
    await expect(page).toHaveURL(new RegExp('/sessions/' + delivered[0].id + '$'));
    await expect(page.getByText(firstReply(delivered[0]), { exact: true })).toBeVisible();
    await capture(page, 'phone-owner-opened');
    await returnHome(page);
  });

  console.log('sidebar-worth-check OK');
} finally {
  await repo?.destroy();
  if (fixture) {
    await fixture.stop();
    await assert.rejects(
      fetch(fixture.origin + '/session/status', { signal: AbortSignal.timeout(3000) })
    );
    console.log('Cleanup OK', fixture.origin);
  }
  await rm(dir, { recursive: true, force: true });
}
