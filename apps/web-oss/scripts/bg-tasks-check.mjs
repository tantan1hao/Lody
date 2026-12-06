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
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  blockOffsite,
  capture,
  connectRepo,
  createBackgroundTaskFixture,
  expandDisclosures,
  expect,
  LoroList,
  LoroMap,
  toLoroContainers,
} from './bg-tasks-browser-fixture.mjs';

const sessionId = '11111111-2222-4333-8444-555555555555';
const sessionDocId = 'session-' + sessionId;
const NL = '\n';
const [distArg, proofArg, sampleArg] = process.argv.slice(2);
assert.ok(distArg && proofArg && sampleArg, 'Usage: bg-tasks-check.mjs DIST PROOF SAMPLE_DIR');
const dist = resolve(distArg);
const proof = resolve(proofArg);
const sample = resolve(sampleArg);
const expected = JSON.parse(await readFile(join(sample, 'expected.json'), 'utf8'));
assert.ok(Array.isArray(expected.tasks) && expected.tasks.length > 0, 'expected.json has tasks');

const STATUS_BY_END = {
  completed: '已完成',
  failed: '失败',
  killed: '停掉',
  running: '运行中',
};
await createBackgroundTaskFixture({
  dist,
  proof,
  tasksDir: join(sample, 'tasks'),
  async prepare({ convertSampleSession, seedSessions }) {
    const converted = convertSampleSession(sample);
    assert.ok(
      converted.history.some((entry) => entry.items?.length),
      'sample conversion produced history items'
    );
    await seedSessions([{ id: sessionId, title: '后台任务样本会话', history: converted.history }]);
  },
  async drive({ origin, streamsOrigin, responder, launchBrowser }) {
    let browser = await launchBrowser();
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
      await expect(page.getByText('（示例：用户让助手在后台跑几件事。已脱敏）')).toBeVisible({
        timeout: 25_000,
      });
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
        page
          .locator('[data-testid="background-task-detail"]')
          .getByText('后台命令', { exact: true })
      ).toBeVisible();
      await expect(page.locator('[data-task-output]')).toContainText(
        'error: sample failure (exit 2)',
        {
          timeout: 15_000,
        }
      );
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
      browser = await launchBrowser();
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
      await expect(page.getByText('（示例：用户让助手在后台跑几件事。已脱敏）')).toBeVisible({
        timeout: 25_000,
      });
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
        page
          .locator('[data-testid="background-task-detail"]')
          .getByText('后台命令', { exact: true })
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
      await appendNotificationEntry(
        streamsOrigin,
        'bsample05',
        'toolu_sample_05',
        '示例后台命令 5'
      );
      await expectRowStatus(page, '示例后台命令 5', '已完成', 'mobile', 30_000);
      await capture(page, proof, 'mobile-06-notification-arrived');
    }

    console.log('bg-tasks-check OK');
  },
});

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
    assert.ok(
      text.includes(status),
      label + ' ' + task.task + ' status ' + status + ' in: ' + text
    );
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
    assert.ok(
      new RegExp('[0-9]+/[0-9]+').test(text),
      label + ' ' + task.task + ' start time in: ' + text
    );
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

async function appendNotificationEntry(streamsOrigin, taskId, toolUseId, description) {
  const repo = await connectRepo(streamsOrigin);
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
      historyList.insertContainer(historyList.length, toLoroContainers(entry, LoroList, LoroMap));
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
