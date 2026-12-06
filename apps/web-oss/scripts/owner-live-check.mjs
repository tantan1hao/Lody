import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const [distArg, proofArg] = process.argv.slice(2);
assert.ok(distArg && proofArg, 'Usage: owner-live-check.mjs DIST PROOF');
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
const buildHtml = await readFile(join(dist, 'index.html'), 'utf8');
const commit = /name="lody-commit" content="([^"]+)"/.exec(buildHtml)?.[1];
assert.ok(commit, 'Missing Web OSS build revision');
await mkdir(proof, { recursive: true });

const workspace = 'lw_local';
const user = 'local:owner';
const machine = '00000000-0000-4000-8000-000000000010';
const machineRoom = `machine-${machine}`;
const oldSession = '00000000-0000-4000-8000-000000000011';
const cpmSession = '00000000-0000-4000-8000-000000000012';
const now = Date.now();
const ago = (minutes) => new Date(now - minutes * 60_000).toISOString();
const longNote =
  'The full specification of this task belongs in the detail.\n' +
  'Keep the entire note here. '.repeat(8);
const last =
  'I checked the first result.\nNext checkpoint is ready.\n<status>literal text</status>\nReviewed the output.\nI will keep the receipt visible.\nClosing line.';
const lastAt = ago(3);
const waiting = Array.from({ length: 7 }, (_, index) => ({
  id: `wait-${index}`,
  title: `Decision ${index + 1}`,
  status: '等长官',
  kind: index === 0 ? 'ask' : 'result',
  owner: 'cc',
  startedAt: ago(120),
  updatedAt: ago(9 + index),
  note: 'Please read the complete request before deciding.',
  ...(index === 0 && { deadline: '12-07 16:00', product: '/synthetic/decision-report.html' }),
}));
const alpha = {
  id: 'flow:lody-alpha',
  title: 'Alpha — the current Lody task with its full title',
  status: '进行中',
  kind: 'result',
  project: 'Lody',
  owner: 'gpt-6.2-sol',
  round: '2',
  talk: 'steer',
  sessionId: 'not-in-lody',
  startedAt: ago(90),
  updatedAt: ago(8),
  note: longNote.trimEnd(),
};
const beta = {
  id: 'flow:lody-beta',
  title: 'Beta — the other Lody task',
  status: '进行中',
  project: 'lody',
  owner: 'modelbest/glm-5.3-mb',
  round: 1,
  talk: 'steer',
  updatedAt: ago(50),
};
const gamma = {
  id: 'flow:xinli-gamma',
  title: 'Gamma — review in progress',
  status: '进行中',
  project: '心里',
  updatedAt: ago(12),
  note: '等主脑看：一段完整的说明',
};
const tasks = [
  ...waiting,
  alpha,
  beta,
  gamma,
  ...[1, 2].map((n) => ({
    id: `done-${n}`,
    title: `Finished ${n}`,
    status: '已完成',
    updatedAt: ago(n + 20),
  })),
  { id: 'digest', kind: 'digest', title: 'Nightly digest', status: '等长官' },
];
const live = {
  at: now,
  tasks: {
    [alpha.id]: { round: 99, last, lastAt },
    [beta.id]: { round: 1 },
  },
};
const ledger = (rows) => JSON.stringify({ at: now, updatedAt: ago(0), tasks: rows });
const wfCards = [
  { card: 'lody-legacy-work', project: 'Lody', title: 'Lody old workflow', session: oldSession },
  {
    card: 'agentcpm-legacy-work',
    project: 'agentCPM',
    title: 'AgentCPM legacy workflow',
    session: cpmSession,
  },
  { card: 'multi-agent-legacy-work', project: '多Agent', title: 'Multi-agent queued work' },
  { card: 'xinli-legacy-work', project: '心里', title: 'Xinli queued work' },
].map((card, index) => ({
  ...card,
  status: card.session ? 'running' : 'queued',
  tone: card.session ? 'run' : 'off',
  updatedAt: Math.floor(now / 1000) - (index === 0 ? 4 * 86_400 : 300),
}));

const fixtureDir = await mkdtemp(join(proof, '.fixture-'));
const boardPath = join(fixtureDir, 'board.json');
await writeFile(boardPath, JSON.stringify({ wfBoard: { at: now, cards: [], holds: [] } }));
const child = spawn('bash', ['scripts/dev-mobile-full.sh'], {
  cwd: root,
  env: {
    PATH: process.env.PATH,
    TMPDIR: fixtureDir,
    LODY_BOARD_JSON: boardPath,
    LODY_DEV_ATTACH_CLIENT: '1',
    LODY_DEV_DIST_DIR: dist,
    LODY_DEV_LORO_BIN: join(root, 'packages/loro-streams-rpc/node_modules/.bin/loro'),
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const closed = once(child, 'close');
child.stderr.pipe(process.stderr);
let startup = '';
const ready = new Promise((resolveOrigin) => {
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    startup += chunk;
    const origin = /^mobile full entry: (http:\/\/127\.0\.0\.1:\d+)\r?\n/m.exec(startup)?.[1];
    if (origin) resolveOrigin(origin);
  });
});

let origin;
let repo;
let browser;
let page;
let prefix;
let isMobile;
const pageErrors = [];
const steps = [];

async function fetchLocal(path) {
  const response = await fetch(origin + path, {
    redirect: 'error',
    signal: AbortSignal.timeout(5_000),
  });
  assert.ok(response.ok, `${path} returned ${response.status}`);
  return response;
}

async function updateMachine(patch) {
  await repo.upsertDocMeta(machineRoom, patch);
  assert.ok((await repo.sync({ scope: 'meta' })).ok, 'Machine metadata must sync to Streams');
}

async function seed() {
  repo = await LoroRepo.create({});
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
  await updateMachine({
    id: machine,
    name: 'Synthetic execution machine',
    os: 'darwin',
    cliVersion: '0.0.0',
    ownerUserId: user,
    sessions: [oldSession, cpmSession],
    brainTasks: ledger(tasks),
    brainLive: JSON.stringify(live),
    wfBoard: { at: now, cards: wfCards, holds: [] },
  });
  const docIds = [];
  for (const wf of wfCards.filter((card) => card.session)) {
    const id = wf.session;
    const docId = `session-${id}`;
    docIds.push(docId);
    const messageId = `${id}-turn`;
    const lastMessageAt = wf.updatedAt * 1000;
    const timestamp = new Date(lastMessageAt).toISOString();
    await repo.upsertDocMeta(docId, {
      id,
      userId: user,
      machineId: machine,
      title: wf.title,
      wf,
      cliType: 'builtin',
      agentType: 'codex',
      status: { type: 'idle' },
      lastMessageAt,
      createdAt: timestamp,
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
      turn.set('userId', user);
      turn.set('status', 'handled');
      turn.set('finished', true);
      turn.set('fileDiff', []);
      const item = turn.setContainer('items', new LoroList()).insertContainer(0, new LoroMap());
      item.set('type', 'text');
      item
        .setContainer('text', new LoroText())
        .insert(0, `Synthetic conversation for ${wf.project}`);
      doc.commit();
    } finally {
      await lease.release();
    }
  }
  assert.ok((await repo.sync({ scope: 'full', docIds })).ok, 'Legacy conversations must sync');
}

async function capture(name) {
  const base = join(proof, `${prefix}-${name}`);
  await page.screenshot({ path: base + '.png', animations: 'disabled', timeout: 5_000 });
  await writeFile(base + '.aria.txt', await page.locator('body').ariaSnapshot({ timeout: 5_000 }));
  steps.push(`${prefix}-${name}`);
  console.log(`PASS ${prefix}-${name}`);
}

async function openPage(mobile, language) {
  isMobile = mobile;
  prefix = mobile ? 'phone' : 'desktop';
  const context = await browser.newContext({
    locale: mobile ? 'zh-CN' : 'en-US',
    viewport: { width: mobile ? 390 : 1440, height: mobile ? 844 : 1000 },
    isMobile: mobile,
    hasTouch: mobile,
    serviceWorkers: 'block',
  });
  await context.addInitScript((lang) => localStorage.setItem('lody-language', lang), language);
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
  );
  await context.routeWebSocket('**/*', (socket) => {
    const endpoint = new URL(socket.url());
    if (endpoint.host === new URL(origin).host) socket.connectToServer();
    else socket.close();
  });
  page = await context.newPage();
  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });
  page.setDefaultTimeout(8_000);
  return context;
}

async function point(locator, { scroll = true } = {}) {
  await expect(locator).toBeVisible();
  if (scroll) await locator.scrollIntoViewIfNeeded();
  const where = await locator.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const x = (Math.max(0, box.left) + Math.min(innerWidth, box.right)) / 2;
    const y = (Math.max(0, box.top) + Math.min(innerHeight, box.bottom)) / 2;
    const hit = document.elementFromPoint(x, y);
    return { x, y, top: hit?.outerHTML.slice(0, 180), hits: Boolean(hit && element.contains(hit)) };
  });
  assert.ok(where.hits, `Coordinate (${where.x}, ${where.y}) is covered by ${where.top}`);
  return where;
}

async function click(locator, options) {
  const { x, y } = await point(locator, options);
  if (isMobile) await page.touchscreen.tap(x, y);
  else await page.mouse.click(x, y);
}

const brainCard = (id) => page.locator(`[data-brain-task="${id}"]`);
const panel = () =>
  page.getByRole('dialog').filter({ has: page.locator('[data-brain-task-detail]') });
const textbox = () => panel().getByRole('textbox');
const owner = (project) =>
  page
    .locator('li')
    .filter({
      has: page.locator(`[data-jg-project="${project}"]`),
    })
    .getByRole('button', { name: /^(找负责人|Find owner)$/ })
    .first();
const currentTask = (id) => page.locator(`[data-brain-task-detail="${id}"]`);
const receipt = (text) => panel().locator('[data-brain-receipt]').filter({ hasText: text });

async function closePanel() {
  await click(panel().getByRole('button', { name: /^(关闭|Close)$/ }));
  await expect(panel()).toHaveCount(0);
}

async function expectAlpha() {
  await expect(currentTask(alpha.id)).toBeVisible({ timeout: 1_000 });
  await expect(panel().getByRole('heading', { name: alpha.title, exact: true })).toBeVisible();
  await expect(panel()).toContainText('gpt-6.2-sol');
  await expect(panel()).toContainText(isMobile ? '第 2 轮' : 'Round 2');
  await expect(panel()).toContainText(isMobile ? '3 分钟前' : '3 minutes ago');
  const latest = panel().locator('[data-brain-last]');
  assert.equal(await latest.textContent(), last);
  await expect(panel().locator(`time[datetime="${lastAt}"]`)).toHaveCount(2);
  await expect(panel().getByRole('link')).toHaveCount(0);
  assert.doesNotMatch(await panel().innerText(), /undefined|null|NaN/);
  assert.ok(
    await panel().evaluate((el) => {
      const box = el.getBoundingClientRect();
      return box.left >= 0 && box.right <= innerWidth && el.scrollWidth <= el.clientWidth;
    }),
    'Detail must fit without horizontal scrolling'
  );
  assert.ok(
    (await panel().textContent()).includes(alpha.note),
    'Full note must be visible in the detail'
  );
}

async function readCommands() {
  assert.ok((await repo.sync({ scope: 'meta' })).ok);
  const { meta } = await repo.getDocMeta(machineRoom);
  return new Map(
    Object.entries(meta)
      .filter(([key, value]) => key.startsWith('brainCmd:') && typeof value === 'string' && value)
      .map(([key, value]) => [key, JSON.parse(value)])
  );
}

async function send(text, double = false) {
  const prior = await readCommands();
  await click(textbox());
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText(`  ${text}  `);
  await expect(textbox()).toHaveValue(`  ${text}  `);
  const submit = panel().getByRole('button', { name: /^(发送|Send)$/ });
  const pointToClick = await point(submit);
  if (double && !isMobile) {
    await page.mouse.dblclick(pointToClick.x, pointToClick.y);
  } else if (double) {
    await page.touchscreen.tap(pointToClick.x, pointToClick.y);
    await page.touchscreen.tap(pointToClick.x, pointToClick.y);
  } else {
    await click(submit);
  }
  let added;
  await expect
    .poll(
      async () => {
        added = [...(await readCommands())].filter(([key]) => !prior.has(key));
        return added.length;
      },
      { timeout: 5_000 }
    )
    .toBe(1);
  const [[key, cmd]] = added;
  assert.deepEqual(cmd, { action: 'steer', task: alpha.id, text, at: cmd.at });
  assert.ok(Number.isFinite(cmd.at));
  await expect(receipt(text)).toHaveAttribute('data-brain-receipt', 'pending');
  await expect(receipt(text)).toContainText(
    isMobile ? '已发出，等执行机收下' : 'Sent. Waiting for the execution machine to receive it'
  );
  await expect(receipt(text)).not.toContainText(
    /执行机已收下|它看到了|The execution machine received it|The owner saw it/
  );
  return `brainCmdDone:${key.slice('brainCmd:'.length)}`;
}

async function reply(key, value) {
  await updateMachine({ [key]: JSON.stringify({ ...value, at: Date.now() }) });
}

async function ownerReasons() {
  const url = page.url();
  for (const [project, reason] of [
    ['投顾', isMobile ? '这个项目现在没有在做的事' : 'This project has no work in progress'],
    [
      '多Agent',
      isMobile
        ? '负责人会话已归档，或没同步到 Lody'
        : 'The owner’s conversation is archived or has not synced to Lody',
    ],
  ]) {
    const button = owner(project);
    await button.scrollIntoViewIfNeeded();
    const box = await button.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= (isMobile ? 390 : 1440));
    await click(button);
    const notice = page.getByText(reason, { exact: true });
    await expect(notice).toBeVisible({ timeout: 1_000 });
    await expect(notice).toBeInViewport({ ratio: 1, timeout: 1_000 });
    assert.equal(page.url(), url);
    await capture(project === '投顾' ? 'g-no-work' : 'g-no-session');
  }
}

async function projectOwners() {
  const url = page.url();
  await click(owner('Lody'));
  await expectAlpha();
  assert.equal(page.url(), url);
  await capture('f-project-alpha');
  await click(panel().getByRole('button', { name: beta.title }));
  await expect(currentTask(beta.id)).toBeVisible();
  await capture('f-project-beta');
  await closePanel();
  await click(owner('心里'));
  await expect(currentTask(gamma.id)).toBeVisible();
  assert.equal(page.url(), url);
  await capture('g-xinli');
  await closePanel();
  await ownerReasons();
  const conversationReads = [];
  page.on('response', (response) => {
    if (
      decodeURIComponent(response.url()).includes(`${workspace}:s:${cpmSession}`) &&
      response.request().method() === 'GET' &&
      response.ok()
    )
      conversationReads.push(response.status());
  });
  await click(owner('agentCPM'));
  await expect(page).toHaveURL(new RegExp(`/sessions/${cpmSession}`));
  await expect(
    page.getByText('Synthetic conversation for agentCPM', { exact: true })
  ).toBeVisible();
  assert.ok(conversationReads.length, 'The legacy session must load its body from Streams');
  await capture('g-legacy-session');
}

try {
  origin = await Promise.race([
    ready,
    closed.then(([code, signal]) => {
      throw new Error(`Preview exited (${code ?? signal})\n${startup}`);
    }),
    delay(30_000, undefined, { ref: false }).then(() => {
      throw new Error(`Preview startup timed out\n${startup}`);
    }),
  ]);
  const [status, config, index] = await Promise.all([
    fetchLocal('/session/status'),
    fetchLocal('/.well-known/lody-oss.json'),
    fetchLocal('/'),
  ]);
  assert.match(status.headers.get('content-type'), /^text\/plain/);
  assert.equal(await status.text(), 'ok');
  const { controlOrigin, workspace: configWorkspace, user: configUser } = await config.json();
  assert.equal(controlOrigin, origin);
  assert.equal(configWorkspace.id, workspace);
  assert.equal(configUser.id, user);
  assert.equal(await index.text(), buildHtml);
  assert.ok(child.kill(0));
  console.log('Doctor OK', { commit, origin, pid: child.pid });
  await seed();

  browser = await chromium.launch({
    headless: true,
    timeout: 15_000,
    args:
      process.env.VERIFY_LODY_SINGLE_PROCESS === '1'
        ? ['--single-process', '--no-zygote', '--disable-gpu', '--disable-software-rasterizer']
        : [],
  });
  const phone = await openPage(true, 'zh_CN');
  await page.goto(origin, { waitUntil: 'commit' });
  const run = page.locator('[data-home-glance-row="run"]');
  await expect(run).toBeVisible({ timeout: 25_000 });
  await click(run);
  await expect(page).toHaveURL(/\/jiangong\?glance=run/);
  // This assertion must precede all manual scrolling on the board.
  await expect(brainCard(alpha.id)).toBeInViewport({ ratio: 1, timeout: 3_000 });
  assert.equal(
    await page.locator('[data-brain-first-running]').getAttribute('data-brain-task'),
    alpha.id
  );
  const overview = page.url();
  await capture('a-home-run-arrival');
  await click(brainCard(alpha.id), { scroll: false });
  await expectAlpha();
  await expect(panel().getByRole('button', { name: '展开' })).toBeVisible();
  await capture('b-alpha');
  await click(panel().getByRole('button', { name: '展开' }));
  await expect(panel().getByRole('button', { name: '收起' })).toBeVisible();
  await capture('b-expanded');

  const first = 'Please check the owner receipt';
  const firstKey = await send(first, true);
  await capture('c-pending');
  await reply(firstKey, { ok: true, seen: false });
  await expect(receipt(first)).toContainText('执行机已收下，它还没看到', { timeout: 5_000 });
  await expect(receipt(first)).not.toContainText('它看到了');
  await capture('c-received');
  await reply(firstKey, { ok: true, seen: true });
  await expect(receipt(first)).toContainText('它看到了', { timeout: 5_000 });
  await expect(receipt(first).locator('time')).toBeVisible();
  await capture('c-seen');

  const second = 'Please retry this step';
  const secondKey = await send(second);
  await capture('c-second-pending');
  await reply(secondKey, {
    ok: false,
    seen: false,
    msg: 'Execution machine rejected this request',
  });
  await expect(receipt(second)).toContainText('Execution machine rejected this request', {
    timeout: 5_000,
  });
  await expect(textbox()).toHaveValue(second);
  await capture('c-failed');

  const third = 'Please check before finishing';
  const thirdKey = await send(third);
  await capture('c-third-pending');
  await reply(thirdKey, { ok: true, seen: false });
  await expect(receipt(third)).toContainText('执行机已收下，它还没看到', { timeout: 5_000 });
  await capture('c-third-received');
  await reply(thirdKey, { ok: false, seen: false, msg: 'The round ended before the owner saw it' });
  await expect(receipt(third)).toContainText('The round ended before the owner saw it', {
    timeout: 5_000,
  });
  await expect(textbox()).toHaveValue(third);
  assert.equal((await readCommands()).size, 3, 'Exactly three commands reached Streams');
  await capture('c-received-then-failed');

  await page.reload({ waitUntil: 'commit' });
  await click(brainCard(alpha.id));
  await expect(receipt(first)).toHaveAttribute('data-brain-receipt', 'seen');
  await expect(receipt(second)).toHaveAttribute('data-brain-receipt', 'failed');
  await expect(receipt(third)).toHaveAttribute('data-brain-receipt', 'failed');
  await expect(panel().locator('[data-brain-receipt]')).toHaveCount(3);
  await capture('c-history-after-refresh');
  const sourcePosition = await brainCard(alpha.id).evaluate((el) => el.getBoundingClientRect().top);
  await page.goBack({ waitUntil: 'commit' });
  await expect(panel()).toHaveCount(0);
  assert.equal(page.url(), overview);
  assert.equal(
    await brainCard(alpha.id).evaluate((el) => el.getBoundingClientRect().top),
    sourcePosition
  );
  await capture('c-browser-back');

  await click(brainCard(beta.id));
  await expect(currentTask(beta.id)).toBeVisible();
  await expect(panel()).toContainText('这一轮还没说话');
  await expect(panel()).toContainText('已 50 分钟没有新动静');
  await capture('d-idle-first-round');
  await closePanel();
  await click(brainCard(gamma.id));
  await expect(panel()).toContainText('这件现在收不了带话');
  await expect(textbox()).toHaveCount(0);
  await expect(panel().getByRole('button', { name: '发送' })).toHaveCount(0);
  await capture('e-no-steering');
  await closePanel();
  await click(brainCard(waiting[0].id));
  await expect(panel()).toContainText(waiting[0].product);
  await expect(panel()).toContainText(waiting[0].deadline);
  await capture('waiting-with-deliverable');
  await closePanel();
  await click(page.getByRole('button', { name: '已完成 (2)', exact: true }));
  await capture('completed-rows');
  await click(brainCard('done-1'));
  await expect(panel()).toContainText('Finished 1');
  await expect(textbox()).toHaveCount(0);
  await capture('completed-details');
  await closePanel();
  await projectOwners();

  const legacy = {
    id: 'ledger-v1',
    title: 'Old ledger work',
    status: '进行中',
    owner: 'legacy-model',
    startedAt: ago(40),
    updatedAt: ago(5),
    note: 'A full old ledger note.',
  };
  await updateMachine({ brainTasks: ledger([legacy]), brainLive: undefined });
  assert.equal(Object.hasOwn((await repo.getDocMeta(machineRoom)).meta, 'brainLive'), false);
  await page.goBack({ waitUntil: 'commit' });
  await expect(page).toHaveURL(overview);
  await click(brainCard(legacy.id));
  await expect(panel()).toContainText(legacy.note);
  await expect(panel()).toContainText('legacy-model');
  await expect(panel()).toContainText('这件现在收不了带话');
  await expect(textbox()).toHaveCount(0);
  assert.doesNotMatch(await panel().innerText(), /undefined|null|NaN|轮次|期限|成品在哪/);
  await capture('h-legacy-no-live');
  await closePanel();
  const brokenLiveRow = { ...legacy, title: 'Old ledger work with invalid live data' };
  await updateMachine({ brainTasks: ledger([brokenLiveRow]), brainLive: '{broken' });
  await expect(brainCard(legacy.id)).toContainText(brokenLiveRow.title);
  await click(brainCard(legacy.id));
  await expect(panel()).toContainText('这一轮还没说话');
  await capture('h-legacy-bad-live');

  await phone.close();
  await updateMachine({ brainTasks: ledger(tasks), brainLive: JSON.stringify(live) });
  await openPage(false, 'en');
  await page.goto(origin, { waitUntil: 'commit', timeout: 20_000 });
  const supervisor = page.getByRole('button', { name: 'Supervisor', exact: true });
  await expect(supervisor).toBeVisible({ timeout: 25_000 });
  await click(supervisor);
  await expect(page).toHaveURL(/\/jiangong$/);
  await click(brainCard(alpha.id));
  await expectAlpha();
  await capture('b-alpha');
  const desktopText = 'Please include the desktop result';
  const desktopKey = await send(desktopText);
  await capture('c-pending');
  await reply(desktopKey, { ok: true, seen: false });
  await expect(receipt(desktopText)).toContainText(
    'The execution machine received it. The owner hasn’t seen it yet',
    { timeout: 5_000 }
  );
  await expect(receipt(desktopText)).not.toContainText('The owner saw it');
  assert.equal((await readCommands()).size, 4, 'Exactly four commands reached Streams');
  await capture('c-received');
  await closePanel();
  await projectOwners();
  await click(brainCard(alpha.id));
  await expectAlpha();
  await capture('session-sidebar-brain-detail');
  assert.deepEqual(pageErrors, [], 'Unexpected browser page errors');
} catch (error) {
  if (page && !page.isClosed()) {
    await page
      .screenshot({ path: join(proof, `${prefix}-failure.png`), timeout: 5_000 })
      .catch(() => {});
    const tree = await page
      .locator('body')
      .ariaSnapshot({ timeout: 5_000 })
      .catch(() => '');
    await writeFile(join(proof, `${prefix}-failure.aria.txt`), tree);
  }
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await repo?.destroy();
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  await closed;
  if (origin) {
    await assert.rejects(
      () => fetch(origin, { signal: AbortSignal.timeout(2_000) }),
      'Preview port remained open'
    );
  }
  await rm(fixtureDir, { recursive: true, force: true });
  console.log('Cleanup OK');
  await writeFile(
    join(proof, 'run.json'),
    JSON.stringify(
      {
        commit,
        command: [process.execPath, ...process.argv.slice(1)],
        exitCode: process.exitCode ?? 0,
        steps,
        pageErrors,
      },
      null,
      2
    ) + '\n'
  );
}
