#!/usr/bin/env node
/**
 * Browser acceptance for the Claude background-tasks panel.
 *
 * Usage: bg-tasks-check.mjs DIST PROOF SAMPLE_DIR
 *
 * DIST is a built web-oss bundle; SAMPLE_DIR is the Claude background-task
 * sample (session.jsonl + expected.json + tasks/). The sample goes through the
 * same conversion a history sync runs (ACP extension replay + history import),
 * is seeded into a local instance, and the real entry — the session page's
 * Session tabs → Background Tasks viewer — is driven with a real browser at
 * 390x844 and 1440 widths. A real LoroStreamsMachineRpcServer serves the
 * sample's task outputs over the production machine-RPC path.
 *
 * The fixture is fronted by a local HTTPS/2 terminator. Production serves the
 * self-hosted web over HTTP/2, where the page's live SSE streams and the
 * machine-RPC POSTs multiplex over one connection. A plain HTTP/1.1 fixture
 * would hit the browser's six-connections-per-origin ceiling (six live stream
 * reads are already open when the panel asks for a file preview), so the RPC
 * append queues forever and times out — a fixture-only failure that cannot
 * happen on the h2 deployment. The terminator is a dumb stream proxy in front
 * of the real web fixture; the only rewrite is the self-hosted config's
 * controlOrigin, so the app sees one https origin end to end.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import net from 'node:net';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '../../..');
const require = createRequire(join(root, 'packages/components/package.json'));
const { chromium, expect } = require('@playwright/test');

const workspaceId = 'lw_local';
const machineId = '00000000-0000-4000-8000-000000000010';
const userId = 'local:owner';
const sessionId = '11111111-2222-4333-8444-555555555555';
const sessionDocId = 'session-' + sessionId;
const sessionStreamId = workspaceId + ':s:' + sessionId;
const sessionTitle = '后台任务样本会话';
const NL = String.fromCharCode(10);

const [distArg, proofArg, sampleArg] = process.argv.slice(2);
assert.ok(distArg && proofArg && sampleArg, 'Usage: bg-tasks-check.mjs DIST PROOF SAMPLE_DIR');
const dist = resolve(distArg);
const proof = resolve(proofArg);
const sample = resolve(sampleArg);
const expected = JSON.parse(await readFile(join(sample, 'expected.json'), 'utf8'));
assert.ok(Array.isArray(expected.tasks) && expected.tasks.length > 0, 'expected.json has tasks');

const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
  cwd: root,
  encoding: 'utf8',
}).trim();
const build = await readFile(join(dist, 'index.html'), 'utf8');
assert.ok(
  build.includes('name="lody-commit" content="' + commit + '"'),
  'Build must match current HEAD'
);
await mkdir(proof, { recursive: true });

// Bundle the helper from source so the check always exercises the current code.
const webRequire = createRequire(join(root, 'apps/web-oss/package.json'));
const viteDir = dirname(webRequire.resolve('vite'));
const esbuild = createRequire(join(viteDir, 'package.json'))('esbuild');
const helperPath = join(root, 'apps/web-oss/node_modules/.cache/bg-tasks-check-helper.mjs');
await mkdir(dirname(helperPath), { recursive: true });
await esbuild.build({
  entryPoints: [join(root, 'apps/web-oss/scripts/bg-tasks-check-helper.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: helperPath,
  logLevel: 'warning',
});
const helper = await import(pathToFileURL(helperPath).href);
const converted = helper.convertSampleSession(sample);
assert.ok(
  converted.history.reduce((count, entry) => count + (entry.items?.length ?? 0), 0) > 0,
  'sample conversion produced history items'
);

async function freePort() {
  return await new Promise((resolvePort) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const value = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolvePort(value));
    });
  });
}

const port = await freePort();
assert.ok(port > 0, 'could not pick a local port');
const streamsPort = port + 1;
const backendOrigin = 'http://127.0.0.1:' + port;
const streamsOrigin = 'http://127.0.0.1:' + streamsPort;
let tlsPort = 0;
for (let attempt = 0; attempt < 8 && (tlsPort === 0 || tlsPort === port || tlsPort === streamsPort); attempt++) {
  tlsPort = await freePort();
}
assert.ok(tlsPort > 0 && tlsPort !== port && tlsPort !== streamsPort, 'could not pick a TLS port');
const origin = 'https://127.0.0.1:' + tlsPort;

const STATUS_BY_END = {
  completed: '已完成',
  failed: '失败',
  killed: '已停止',
  running: '运行中',
};
const fixtureDir = await mkdtemp(join(proof, '.fixture-'));
const board = join(fixtureDir, 'board.json');
await writeFile(board, JSON.stringify({ wfBoard: { at: 0, cards: [], holds: [] } }));

const child = spawn('bash', ['scripts/dev-mobile-full.sh'], {
  cwd: root,
  env: {
    PATH: process.env.PATH,
    LODY_BOARD_JSON: board,
    LODY_DEV_ATTACH_CLIENT: '1',
    LODY_DEV_DIST_DIR: dist,
    LODY_DEV_LORO_BIN: join(root, 'packages/loro-streams-rpc/node_modules/.bin/loro'),
    LODY_DEV_FAKE_AUTH: '1',
    WF_PORT_BASE: String(port),
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const closed = once(child, 'close');
const stopFixture = async () => {
  if (child.exitCode === null) {
    child.kill('SIGTERM');
    await Promise.race([closed, delay(10_000)]);
  }
};
let stdout = '';
let stderr = '';
child.stderr.setEncoding('utf8').on('data', (chunk) => {
  stderr += chunk;
});
const ready = new Promise((resolveEntry, reject) => {
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk;
    if (stdout.includes('mobile full entry: ' + backendOrigin + NL)) resolveEntry();
  });
  void closed.then(([code, signal]) =>
    reject(new Error('Web fixture exited (' + (code ?? signal) + ')' + NL + stdout + stderr))
  );
});

/** Local HTTPS/2 terminator in front of the http web fixture. */
async function startH2Proxy() {
  const backend = new URL(backendOrigin);
  const keyPath = join(fixtureDir, 'key.pem');
  const certPath = join(fixtureDir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath,
      '-days', '2', '-nodes', '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
    ],
    { stdio: 'ignore' }
  );
  const server = http2.createSecureServer(
    { key: await readFile(keyPath), cert: await readFile(certPath), allowHTTP1: true },
    (req, res) => {
      const target = new URL(req.url, backend);
      const headers = { ...req.headers };
      for (const name of Object.keys(headers)) {
        if (name.startsWith(':')) delete headers[name];
      }
      for (const name of ['connection', 'keep-alive', 'proxy-connection', 'upgrade', 'host']) {
        delete headers[name];
      }
      headers.host = backend.host;
      const proxyReq = http.request(target, { method: req.method, headers }, (proxyRes) => {
        const resHeaders = { ...proxyRes.headers };
        for (const name of ['connection', 'keep-alive', 'transfer-encoding']) {
          delete resHeaders[name];
        }
        if (target.pathname === '/.well-known/lody-oss.json') {
          const chunks = [];
          proxyRes.on('data', (chunk) => chunks.push(chunk));
          proxyRes.on('end', () => {
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              parsed.controlOrigin = origin;
              const body = JSON.stringify(parsed);
              res.writeHead(proxyRes.statusCode ?? 502, {
                ...resHeaders,
                'content-type': 'application/json',
                'content-length': String(Buffer.byteLength(body)),
              });
              res.end(body);
            } catch (error) {
              res.writeHead(502);
              res.end('h2 proxy: config rewrite failed');
            }
          });
          return;
        }
        res.writeHead(proxyRes.statusCode ?? 502, resHeaders);
        if (typeof res.flushHeaders === 'function') res.flushHeaders();
        proxyRes.pipe(res);
      });
      proxyReq.on('error', (error) => {
        try {
          res.writeHead(502);
          res.end('h2 proxy: backend error: ' + String(error).slice(0, 200));
        } catch {
          // Response already started; nothing to report.
        }
      });
      req.pipe(proxyReq);
    }
  );
  return server;
}

function httpsText(pathname) {
  return new Promise((resolveText, reject) => {
    const request = https.get(
      origin + pathname,
      { rejectUnauthorized: false, signal: AbortSignal.timeout(5000) },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () =>
          resolveText({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') })
        );
      }
    );
    request.on('error', reject);
  });
}

let browser;
let responder;
let proxy;
try {
  await Promise.race([
    ready,
    delay(30_000, undefined, { ref: false }).then(() => {
      throw new Error('Web fixture startup timed out' + NL + stdout + stderr);
    }),
  ]);
  console.log('fixture up:', backendOrigin, 'launcher PID', child.pid);

  proxy = await startH2Proxy();
  await new Promise((resolveListen, rejectListen) => {
    proxy.once('error', rejectListen);
    proxy.listen(tlsPort, '127.0.0.1', resolveListen);
  });
  console.log('h2 front listening on', origin);

  const [status, config, index] = await Promise.all([
    httpsText('/session/status'),
    httpsText('/.well-known/lody-oss.json'),
    httpsText('/'),
  ]);
  assert.equal(status.status, 200);
  assert.equal(status.text, 'ok');
  const oss = JSON.parse(config.text);
  assert.equal(oss.controlOrigin, origin);
  assert.equal(oss.workspace.id, workspaceId);
  assert.equal(index.text, build);
  console.log('Doctor OK', { origin, workspace: workspaceId });

  await seedStreams(origin, converted.history);
  responder = helper.startMachineResponder({
    baseUrl: streamsOrigin,
    workspaceId,
    machineId,
    tasksDir: join(sample, 'tasks'),
  });
  await responder.ready;
  console.log('machine responder listening on', streamsOrigin);

  // The execution sandbox cannot run Chromium's multi-process MachPortRendezvous server;
  // BG_TASKS_CHECK_SINGLE_PROCESS=1 mirrors phone.mjs's VERIFY_LODY_SINGLE_PROCESS.
  const launchArgs =
    process.env.BG_TASKS_CHECK_SINGLE_PROCESS === '1'
      ? ['--single-process', '--no-zygote', '--disable-gpu', '--disable-software-rasterizer']
      : [];
  browser = await chromium.launch({ headless: true, args: launchArgs, timeout: 15_000 });

  // ---------- Desktop 1440 ----------
  {
    const context = await browser.newContext({
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
      serviceWorkers: 'block',
      ignoreHTTPSErrors: true,
    });
    await blockOffsite(context, origin);
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    page.on('console', (message) => {
      const text = message.text();
      if (/auth|rpc|token|error|warn/i.test(text)) console.log('[page]', text.slice(0, 240));
    });
    await page.goto(origin + '/local/sessions/' + sessionId, { waitUntil: 'commit' });
    await expect(
      page.getByText('（示例：用户让助手在后台跑几件事。已脱敏）')
    ).toBeVisible({ timeout: 25_000 });
    await capture(page, proof, 'desktop-00-session');
    await page.getByRole('button', { name: '显示侧边栏' }).click();
    await page.getByRole('button', { name: '添加面板' }).click();
    await page.getByRole('menuitem', { name: '后台任务' }).click();
    await expect(page.locator('[data-testid="background-tasks-panel"]')).toBeVisible();
    await capture(page, proof, 'desktop-01-panel');
    await assertAllRows(page, 'desktop');
    await openTaskDetail(page, '示例后台命令 2', 'desktop');
    // The detail's Type field must show the kind label, not blank. Exact match:
    // the task title also contains these characters.
    await expect(
      page.locator('[data-testid="background-task-detail"]').getByText('后台命令', { exact: true })
    ).toBeVisible();
    await expect(page.locator('[data-task-output]')).toContainText('error: sample failure (exit 2)', {
      timeout: 15_000,
    });
    await capture(page, proof, 'desktop-02-failed-output');
    await openTaskDetail(page, '示例子代理 1', 'desktop');
    await expect(
      page.locator('[data-testid="background-task-detail"]').getByText('子代理', { exact: true })
    ).toBeVisible();
    await capture(page, proof, 'desktop-03-subagent-detail');
  }

  // ---------- Mobile 390x844 ----------
  // Single-process Chromium (the sandbox mode) cannot serve a second browser
  // context, so relaunch for the mobile pass instead of adding one. The mobile
  // pass also appends the live completion notification, so it stays last and
  // the desktop pass still sees the sample's original running task.
  {
    await browser?.close().catch(() => {});
    browser = await chromium.launch({ headless: true, args: launchArgs, timeout: 15_000 });
    const context = await browser.newContext({
      locale: 'zh-CN',
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      serviceWorkers: 'block',
      ignoreHTTPSErrors: true,
    });
    await blockOffsite(context, origin);
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    page.on('console', (message) => {
      const text = message.text();
      if (/auth|rpc|token|error|warn/i.test(text)) console.log('[page]', text.slice(0, 240));
    });
    await page.goto(origin + '/local/sessions/' + sessionId, { waitUntil: 'commit' });
    await expect(
      page.getByText('（示例：用户让助手在后台跑几件事。已脱敏）')
    ).toBeVisible({ timeout: 25_000 });
    await capture(page, proof, 'mobile-01-session');

    await page.getByRole('button', { name: '会话标签页' }).first().click();
    const sheet = page.getByRole('dialog', { name: '标签页' });
    await expect(sheet).toBeVisible({ timeout: 15_000 });
    await sheet.getByRole('button', { name: '后台任务', exact: true }).click();
    await expect(page.locator('[data-testid="background-tasks-panel"]')).toBeVisible();
    await capture(page, proof, 'mobile-02-panel');

    await assertAllRows(page, 'mobile');
    await capture(page, proof, 'mobile-03-all-rows');

    await openTaskDetail(page, '示例后台命令 2', 'mobile');
    await capture(page, proof, 'mobile-04-detail');
    const output = page.locator('[data-task-output]');
    await expect(output).toBeVisible({ timeout: 30_000 });
    await expect(output).toContainText('error: sample failure (exit 2)', { timeout: 15_000 });
    // The detail's Type field must show the kind label, not blank. Exact match:
    // the task title also contains these characters.
    await expect(
      page.locator('[data-testid="background-task-detail"]').getByText('后台命令', { exact: true })
    ).toBeVisible();
    assert.ok(
      (await output.getAttribute('class')).includes('overflow-auto'),
      'output area scrolls'
    );
    await capture(page, proof, 'mobile-04-failed-output');

    // Output file removed: the row must say so instead of blanking out.
    responder.setMissing(new Set(['bsample03.output']));
    await openTaskDetail(page, '示例后台命令 3', 'mobile');
    await expect(page.getByText('输出文件已经不在了。')).toBeVisible({ timeout: 15_000 });
    await capture(page, proof, 'mobile-05-output-gone');
    responder.setMissing(new Set());

    // Completion notification arrives live: the row flips without a reload.
    await expectRowStatus(page, '示例后台命令 5', '运行中', 'mobile');
    await appendNotificationEntry(origin, 'bsample05', 'toolu_sample_05', '示例后台命令 5');
    await expectRowStatus(page, '示例后台命令 5', '已完成', 'mobile', 30_000);
    await capture(page, proof, 'mobile-06-notification-arrived');
  }

  console.log('bg-tasks-check OK');
} finally {
  await browser?.close().catch(() => {});
  responder?.stop();
  await new Promise((resolveClose) => {
    if (!proxy) return resolveClose();
    proxy.close(() => resolveClose());
  });
  await stopFixture();
}

async function blockOffsite(context, pageOrigin) {
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === pageOrigin ? route.continue() : route.abort()
  );
  await context.routeWebSocket('**/*', (socket) => {
    if (new URL(socket.url()).host === new URL(pageOrigin).host) socket.connectToServer();
    else socket.close();
  });
}

async function capture(page, proofDir, name) {
  await page.screenshot({ path: join(proofDir, name + '.png'), fullPage: false, timeout: 10_000 });
  await writeFile(join(proofDir, name + '.aria.txt'), await page.locator('body').ariaSnapshot());
  console.log('captured', name);
}


async function expandDisclosures(page) {
  // History and its day groups are collapsed by default; open them so every
  // task row is on screen.
  for (let pass = 0; pass < 4; pass++) {
    const closedTriggers = await page
      .locator('button[aria-expanded="false"]')
      .filter({ hasText: new RegExp('（[0-9]+）$') })
      .all();
    if (closedTriggers.length === 0) return;
    for (const trigger of closedTriggers) await trigger.click();
  }
}

function taskRow(page, description) {
  return page
    .locator('[data-testid="background-tasks-panel"] button')
    .filter({ hasText: description })
    .first();
}

async function expectRowStatus(page, description, status, label, timeout) {
  await backToList(page);
  await expandDisclosures(page);
  const row = taskRow(page, description);
  await expect(row).toContainText(status, { timeout: timeout ?? 10_000 });
  console.log(label + ': row "' + description + '" shows ' + status);
}

async function backToList(page) {
  const detail = page.locator('[data-testid="background-task-detail"]');
  if (await detail.isVisible().catch(() => false)) {
    await detail.getByRole('button', { name: '返回' }).click();
    await expect(page.locator('[data-testid="background-tasks-panel"]')).toBeVisible({
      timeout: 10_000,
    });
  }
}

async function assertAllRows(page, label) {
  await expandDisclosures(page);
  for (const task of expected.tasks) {
    const row = taskRow(page, task.description);
    await expect(row).toBeVisible();
    const text = (await row.textContent()) ?? '';
    const status = STATUS_BY_END[task.end];
    assert.ok(text.includes(status), label + ' ' + task.task + ' status ' + status + ' in: ' + text);
    if (task.exit_code !== null) {
      assert.ok(
        text.includes('exit ' + task.exit_code),
        label + ' ' + task.task + ' exit code in: ' + text
      );
    }
    assert.ok(
      text.includes(task.kind === 'bash' ? '后台命令' : '子代理'),
      label + ' ' + task.task + ' kind in: ' + text
    );
    assert.ok(new RegExp('[0-9]+/[0-9]+').test(text), label + ' ' + task.task + ' start time in: ' + text);
    assert.ok(
      text.includes(task.description),
      label + ' ' + task.task + ' description in: ' + text
    );
  }
  console.log(label + ': all ' + expected.tasks.length + ' rows verified');
}

async function openTaskDetail(page, description, label) {
  await backToList(page);
  await expandDisclosures(page);
  const row = taskRow(page, description);
  await expect(row).toBeVisible();
  await row.click();
  await expect(page.locator('[data-testid="background-task-detail"]')).toBeVisible({
    timeout: 10_000,
  });
  console.log(label + ': opened detail for ' + description);
}

async function connectRepo() {
  const importRepo = async (name) => {
    const resolved = require.resolve(name);
    const entry = resolved.endsWith('.cjs') ? resolved.slice(0, -4) + '.js' : resolved;
    return import(pathToFileURL(entry).href); }
  const [{ LoroRepo }, { StreamsTransportAdapter }] = await Promise.all([
    importRepo('loro-repo'),
    importRepo('loro-repo/transport/streams'),
  ]);
  const repo = await LoroRepo.create({});
  await repo.addTransport(
    'streams',
    new StreamsTransportAdapter({
      baseUrl: streamsOrigin,
      bucketId: 'lody',
      metaStreamId: workspaceId + ':meta',
      docStreamId: (docId) => workspaceId + ':s:' + docId.slice('session-'.length),
      auth: () => undefined,
      persistence: { mode: 'ephemeral' },
    })
  );
  return repo;
}

function toLoroContainers(value, LoroList, LoroMap) {
  if (Array.isArray(value)) {
    const list = new LoroList();
    value.forEach((item) => list.insertContainer(list.length, toLoroContainers(item, LoroList, LoroMap)));
    return list;
  }
  if (value !== null && typeof value === 'object') {
    const map = new LoroMap();
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue;
      if (entry === null || typeof entry !== 'object') map.set(key, entry);
      else map.setContainer(key, toLoroContainers(entry, LoroList, LoroMap));
    }
    return map;
  }
  return value;
}

async function seedStreams(originUrl, history) {
  void originUrl;
  const { LoroList, LoroMap } = require('loro-crdt');
  const repo = await connectRepo();
  try {
    const lastMessageAt = Date.now();
    const timestamp = new Date(lastMessageAt).toISOString();
    await repo.upsertDocMeta('machine-' + machineId, {
      id: machineId,
      name: 'Sample machine',
      ownerUserId: userId,
      cliVersion: '0.0.0',
      os: 'darwin',
      sessions: [sessionId],
    });
    await repo.upsertDocMeta(sessionDocId, {
      id: sessionId,
      title: sessionTitle,
      userId,
      machineId,
      lastMessageAt,
      createdAt: timestamp,
      cliType: 'builtin',
      agentType: 'claude',
      status: { type: 'idle' },
      isPinned: false,
    });
    const lease = await repo.acquireDoc(sessionDocId);
    try {
      const { doc } = lease;
      doc.getMap('session').set('id', sessionId);
      const historyList = doc.getList('history');
      for (const [index, entry] of history.entries()) {
        historyList.insertContainer(
          index,
          toLoroContainers(entry, LoroList, LoroMap)
        );
      }
      doc.commit();
    } finally {
      await lease.release();
    }
    const report = await repo.sync({ scope: 'full', docIds: [sessionDocId] });
    assert.ok(report.ok, 'sample session must be published to Streams');
    console.log('seeded sample session', sessionStreamId, 'with', history.length, 'entries');
  } finally {
    await repo.destroy();
  }
}

async function appendNotificationEntry(originUrl, taskId, toolUseId, description) {
  void originUrl;
  const { LoroList, LoroMap } = require('loro-crdt');
  const repo = await connectRepo();
  try {
    const lease = await repo.acquireDoc(sessionDocId);
    try {
      const { doc } = lease;
      const historyList = doc.getList('history');
      const entry = {
        id: 'sample-notification-' + taskId,
        role: 'user',
        items: [
          {
            type: 'text',
            text: [
              '<task-notification>',
              '<task-id>' + taskId + '</task-id>',
              '<tool-use-id>' + toolUseId + '</tool-use-id>',
              '<output-file>/tmp/claude-sample/tasks/' + taskId + '.output</output-file>',
              '<status>completed</status>',
              '<summary>Background command "' + description + '" completed (exit code 0)</summary>',
              '</task-notification>',
            ].join(NL),
          },
        ],
        timestamp: new Date().toISOString(),
        status: 'seen',
        read: true,
        finished: true,
        fileDiff: [],
      };
      historyList.insertContainer(
        historyList.length,
        toLoroContainers(entry, LoroList, LoroMap)
      );
      doc.commit();
    } finally {
      await lease.release();
    }
    const report = await repo.sync({ scope: 'full', docIds: [sessionDocId] });
    assert.ok(report.ok, 'notification entry must be published');
    console.log('appended completion notification for', taskId);
  } finally {
    await repo.destroy();
  }
}

