import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const [distArg, proofArg, mode] = process.argv.slice(2);
assert.ok(distArg && proofArg, 'Usage: sidebar-enter-check.mjs DIST PROOF [--baseline]');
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
const ownSession = '00000000-0000-4000-8000-000000000011';
const now = Date.now();
const updatedAt = new Date(now).toISOString();
const mainBrain = '00000000-0000-4000-8000-000000000012';
const tasks = [
  { id: 'ask-row', title: 'Synthetic decision', kind: 'ask', status: '等长官' },
  {
    id: 'cc-row',
    title: 'Synthetic coordinator task',
    kind: 'result',
    owner: 'cc',
    status: '进行中',
    sessionId: ownSession,
  },
  {
    id: 'running-with-session',
    title: 'Synthetic linked task',
    status: '进行中',
    sessionId: ownSession,
  },
  {
    id: 'running-no-session',
    title: 'Synthetic headless task',
    status: '进行中',
    sessionId: 'headless-worker-thread',
  },
].map((task) => ({ project: 'Lody', updatedAt, ...task }));

const message = 'Synthetic conversation loaded from Streams';
const wf = {
  card: 'sidebar-enter-check',
  project: 'Lody',
  title: 'Synthetic project graph card',
  status: 'running',
  tone: 'run',
  updatedAt: Math.floor(now / 1000),
  lastOutputAt: Math.floor(now / 1000),
};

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
    sessions: [mainBrain, ownSession],
    brainTasks: JSON.stringify({ at: now, updatedAt, tasks }),
    wfBoard: { at: now, cards: [wf], holds: [] },
  });
  for (const [session, title] of [
    [mainBrain, '主脑'],
    [ownSession, 'Synthetic worker conversation'],
  ]) {
    const turnId = `synthetic-turn-${session}`;
    const docId = `session-${session}`;
    await repo.upsertDocMeta(docId, {
      id: session,
      userId: user,
      machineId: machine,
      title,
      cliType: 'builtin',
      agentType: 'codex',
      status: { type: 'idle' },
      lastMessageAt: now,
      createdAt: updatedAt,
      latestUserMsgId: turnId,
    });
    const lease = await repo.acquireDoc(docId);
    try {
      const { doc } = lease;
      doc.getMap('session').set('id', session);
      const turn = doc.getList('history').insertContainer(0, new LoroMap());
      for (const [key, value] of Object.entries({
        id: turnId,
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
}

await mkdir(proof, { recursive: true });
const fixture = await mkdtemp(join(proof, '.fixture-'));
const boardPath = join(fixture, 'board.json');
// Seed via Streams only. A board object also creates the development fallback main brain.
await writeFile(boardPath, 'null');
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

const click = (locator, phone) => (phone ? locator.tap() : locator.click());
const taskRow = (page, id) => page.locator(`[data-sidebar-brain-task="${id}"]`);
const composer = (page) => page.locator('[data-keyboard-nav="composer"]:visible');
const supervisorEntry = (page, phone) =>
  phone
    ? page.locator('[data-home-glance-row="run"]')
    : page.getByRole('button', { name: '监工', exact: true });

async function screenshot(page, name) {
  await page.screenshot({ path: join(proof, name + '.png'), animations: 'disabled' });
  await writeFile(join(proof, name + '.aria.txt'), await page.locator('body').ariaSnapshot());
}

async function openPage(phone) {
  browser = await chromium.launch({
    headless: true,
    timeout: 15_000,
    args:
      process.env.VERIFY_LODY_SINGLE_PROCESS === '1'
        ? ['--single-process', '--no-zygote', '--disable-gpu', '--disable-software-rasterizer']
        : [],
  });
  const context = await browser.newContext({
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
  page.setDefaultTimeout(8000);
}

async function home(phone) {
  await page.goto(origin, { waitUntil: 'commit', timeout: 25_000 });
  await expect(supervisorEntry(page, phone)).toBeVisible({ timeout: 25_000 });
  assert.equal(await page.evaluate(() => innerWidth), phone ? 390 : 1440);
}

async function openSidebar(phone) {
  if (phone) await page.getByRole('button', { name: '导航菜单', exact: true }).tap();
}

function classify(pathname) {
  pathname = pathname.replace(/\/$/, '');
  if (pathname.endsWith(`/sessions/${mainBrain}`)) return 'main-brain';
  if (pathname.endsWith(`/sessions/${ownSession}`)) return 'own-session';
  if (pathname.endsWith('/jiangong')) return 'jiangong';
  return 'detail';
}

async function enterTask(task, phone, surface) {
  await openSidebar(phone);
  const row = taskRow(page, task.id);
  const useBrain = task.id !== 'running-with-session';
  const expectedDraft = useBrain ? `关于「${task.title}」：` : '';
  await expect(row).toBeVisible();
  // Use the page clock for the real pointer click and first editable frame.
  await row.evaluate((button, expectedDraft) => {
    window.sidebarEntryTiming = new Promise((resolve) => {
      button.addEventListener(
        'click',
        () => {
          const start = performance.now();
          const marks = {};
          const check = () => {
            const input = [...document.querySelectorAll('[data-keyboard-nav="composer"]')].find(
              (node) => node.getClientRects().length && !node.closest('[aria-hidden="true"]')
            );
            const pathname = location.pathname;
            const hasInput = !!input && !input.disabled && !input.readOnly;
            const prefill = input?.value ?? '';
            const focusedAtEnd =
              input === document.activeElement &&
              input?.selectionStart === prefill.length &&
              input.selectionEnd === prefill.length;
            const ms = performance.now() - start;
            if (pathname.includes('/sessions/')) marks.route ??= Math.ceil(ms);
            if (hasInput) marks.input ??= Math.ceil(ms);
            if (prefill === expectedDraft) marks.draft ??= Math.ceil(ms);
            if (
              pathname.endsWith('/jiangong') ||
              ms > 5000 ||
              (pathname.includes('/sessions/') &&
                hasInput &&
                prefill === expectedDraft &&
                (!expectedDraft || focusedAtEnd))
            ) {
              resolve({ pathname, ms, hasInput, prefill, focusedAtEnd, marks });
            } else {
              requestAnimationFrame(check);
            }
          };
          requestAnimationFrame(check);
        },
        { once: true }
      );
    });
  }, expectedDraft);
  await click(row, phone);
  const timing = await page.evaluate(() =>
    Promise.race([
      window.sidebarEntryTiming,
      new Promise((resolve) => setTimeout(() => resolve(null), 6000)),
    ])
  );
  assert.ok(timing, `${surface}/${task.id}: no click timing`);
  const result = {
    landed: classify(timing.pathname),
    landed_jiangong: timing.pathname.endsWith('/jiangong'),
    ms: Math.ceil(timing.ms),
    has_input: timing.hasInput,
    prefill: timing.prefill,
    task_title: task.title,
  };
  assert.equal(
    result.landed,
    useBrain ? 'main-brain' : 'own-session',
    JSON.stringify({ ...result, pathname: timing.pathname })
  );
  assert.ok(
    result.has_input && result.ms <= 1000,
    JSON.stringify({ ...result, marks: timing.marks })
  );
  await expect(composer(page)).toBeEditable();
  await expect(composer(page)).toHaveValue(expectedDraft);
  if (useBrain) {
    assert.ok(timing.focusedAtEnd, `${surface}/${task.id}: draft caret not focused at end`);
    await expect(
      page.locator('[data-session-turn-id]').filter({ hasText: expectedDraft })
    ).toHaveCount(0);
  }
  await expect(page.getByText(message, { exact: true })).toBeVisible();
  await screenshot(page, `${surface}-${task.id}`);
  console.log('PASS', surface, task.id, result.ms, 'ms');
  return result;
}

async function checkBoard(phone, surface) {
  await click(supervisorEntry(page, phone), phone);
  await expect(page).toHaveURL(/\/jiangong(?:\?|$)/);
  const tabs = page.locator('[data-jg-project-tabs]');
  const graph = page.locator('[data-jg-flow]');
  const summary = page.locator('[data-jg-overview]');
  const lane = page.locator('[data-brain-lane-list]');
  const brain = tabs.getByRole('button', { name: '主脑', exact: true });
  await expect(tabs).toBeVisible();
  await expect(graph.getByText(wf.title, { exact: true }).first()).toBeVisible();
  await expect(summary).toHaveCount(0);
  await expect(lane).toHaveCount(0);
  const defaultView =
    (await graph.isVisible()) && (await tabs.isVisible()) ? 'project-tabs-flow' : 'other';
  const brainTabPresent = await brain.isVisible();
  await screenshot(page, `${surface}-jiangong-default`);
  await click(brain, phone);
  await expect(brain).toHaveAttribute('aria-pressed', 'true');
  await expect(summary).toBeVisible();
  await expect(lane).toBeVisible();
  const geometry = await lane.evaluate((list) => {
    const [first, second] = [...list.children].map((card) => card.getBoundingClientRect());
    return {
      horizontal: list.scrollWidth > list.clientWidth + 1,
      vertical: !!first && !!second && second.top >= first.bottom,
    };
  });
  assert.ok(geometry.vertical && !geometry.horizontal, JSON.stringify(geometry));
  await screenshot(page, `${surface}-jiangong-brain`);
  return {
    default_view: defaultView,
    brain_tab_present: brainTabPresent,
    lane_horizontal_scroll: geometry.horizontal,
  };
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
    await openPage(true);
    await home(true);
    await openSidebar(true);
    await taskRow(page, 'ask-row').tap();
    await expect(page).toHaveURL(/\/jiangong(?:\?|$)/);
    await expect(page.locator('[data-jg-overview]')).toBeVisible();
    const landed = classify(new URL(page.url()).pathname);
    await screenshot(page, 'baseline-ask-row-phone');
    await writeFile(
      join(proof, 'baseline.json'),
      JSON.stringify({ ref, 'ask-row-landed': landed }) + '\n'
    );
  } else {
    const baseline = JSON.parse(await readFile(join(proof, 'baseline.json'), 'utf8'));
    assert.equal(baseline['ask-row-landed'], 'jiangong');
    assert.notEqual(baseline.ref, ref, 'Baseline must come from the earlier build');
    const scenarios = Object.fromEntries(tasks.map(({ id }) => [id, {}]));
    const jiangong = {};
    for (const [surface, phone] of [
      ['phone', true],
      ['desktop', false],
    ]) {
      await openPage(phone);
      await home(phone);
      const homeUrl = page.url();
      for (const task of tasks) {
        scenarios[task.id][surface] = await enterTask(task, phone, surface);
        await page.evaluate(() => history.back());
        await expect(page).toHaveURL(homeUrl);
        await expect(supervisorEntry(page, phone)).toBeVisible();
      }
      jiangong[surface] = await checkBoard(phone, surface);
      await browser.close();
      browser = undefined;
    }
    assert.deepEqual(pageErrors, []);
    await writeFile(
      join(proof, 'sidebar.json'),
      JSON.stringify({ ref, baseline, scenarios, jiangong }, null, 2) + '\n'
    );
  }
  assert.deepEqual(pageErrors, []);
} catch (error) {
  if (page && !page.isClosed()) await screenshot(page, 'failure').catch(() => {});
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
