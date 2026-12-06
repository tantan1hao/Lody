#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  blockOffsite,
  capture,
  createBackgroundTaskFixture,
  expandDisclosures,
  expect,
} from './bg-tasks-browser-fixture.mjs';

const [distArg, proofArg, sampleArg] = process.argv.slice(2);
assert.ok(
  distArg && proofArg && sampleArg,
  'Usage: bg-panel-truth-check.mjs DIST PROOF SAMPLE_DIR'
);
const dist = resolve(distArg);
const proof = resolve(proofArg);
const sample = resolve(sampleArg);
const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));
const want = await readJson(join(sample, 'want.json'));
const categories = Object.keys(want);
assert.equal(categories.length, 16, 'sixteen sample categories');
const sampleHistory = await Promise.all(
  categories.map((name) => readJson(join(sample, name + '.json')))
);
const states = ['failed', 'stopped', 'running', 'ended', 'completed', 'no_end_record'];

const sessions = [...categories, '__all__'].map((name, index) => {
  const id = '11111111-2222-4333-8444-' + String(index + 1).padStart(12, '0');
  const title = '后台任务样本 ' + name;
  const history = name === '__all__' ? sampleHistory.flat() : sampleHistory[index];
  const entries = new Map();
  for (const entry of history) {
    const previous = entries.get(entry.id);
    entries.set(
      entry.id,
      previous ? { ...entry, items: [...previous.items, ...entry.items] } : entry
    );
  }
  return {
    id,
    name,
    title,
    history: [
      {
        id: 'fixture-marker',
        role: 'user',
        timestamp: '2026-12-04T00:00:00.000Z',
        items: [{ type: 'text', text: title }],
        finished: true,
      },
      ...[...entries.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp)),
    ],
  };
});

const panelSelector = '[data-testid="background-tasks-panel"]';
const rowSelector = '[data-background-task-row]';
const labels = {
  kind: { command: '后台命令', subagent: '子代理', monitor: '监控' },
  state: {
    running: '运行中',
    completed: '已完成',
    failed: '失败',
    stopped: '停掉',
    ended: '已结束',
    no_end_record: '没有结束记录',
  },
};

async function openPanel(page, origin, session, mobile) {
  await page.goto(origin + '/local/sessions/' + session.id, { waitUntil: 'domcontentloaded' });
  await expect(page.getByText(session.title, { exact: true }).last()).toBeVisible({
    timeout: 25_000,
  });
  const panel = page.locator(panelSelector);
  if (!(await panel.isVisible())) {
    if (mobile) {
      await page.getByRole('button', { name: '会话标签页' }).first().click();
      const sheet = page.getByRole('dialog', { name: '标签页' });
      await sheet.getByRole('button', { name: '后台任务', exact: true }).click();
    } else {
      const openSidebar = page.getByRole('button', { name: '显示侧边栏' });
      if (await openSidebar.isVisible()) await openSidebar.click();
      await page.getByRole('button', { name: '添加面板' }).click();
      await page.getByRole('menuitem', { name: '后台任务' }).click();
    }
  }
  await expect(panel).toBeVisible();
  await expect(
    panel
      .locator('h3, button, div')
      .filter({
        hasText: /这个会话还没有后台任务|失败|停掉|运行中|已结束|没有结束记录|历史|最近 1 小时结束/,
      })
      .last()
  ).toBeVisible();
  await expandDisclosures(panel);
  return panel;
}

class RowsMismatch extends Error {}

function checkRows(name, rows, expected) {
  const fail = (reason) => {
    throw new RowsMismatch(name + ' ' + reason + ' — ' + JSON.stringify(rows));
  };
  if ('rows' in expected && rows.length !== expected.rows)
    fail('expected ' + expected.rows + ' rows');
  if (expected.rowsIn && !expected.rowsIn.includes(rows.length)) fail('unexpected row count');
  for (const row of rows) {
    for (const key of ['kind', 'state', 'exitCode', 'name', 'hasOutput']) {
      if (key in expected && row[key] !== expected[key]) fail(key + ' should be ' + expected[key]);
    }
    if (expected.stateIn && !expected.stateIn.includes(row.state)) fail('unexpected state');
    if (expected.stateIfListed && row.state !== expected.stateIfListed) fail('unexpected state');
    if (!expected.webCannotDecide && row.state === 'running') fail('unexpected running task');
    if (expected.outputFileEndsWith && !row.outputFile?.endsWith(expected.outputFileEndsWith)) {
      fail('wrong output file');
    }
    if (name === 'agent-restart-stopped-unnamed' && row.outputFile) fail('invented output file');
  }
}

async function readRows(panel) {
  const rendered = await panel.locator(rowSelector).evaluateAll((elements) =>
    elements.map((element) => {
      const { taskId, taskKind, taskState, taskExitCode, taskHasOutput, taskOutputFile, taskName } =
        element.dataset;
      const button = element.querySelector('button');
      return {
        row: {
          id: taskId,
          kind: taskKind,
          state: taskState,
          exitCode: taskExitCode === undefined ? null : Number(taskExitCode),
          hasOutput: taskHasOutput === 'true',
          outputFile: taskOutputFile ?? null,
          name: taskName,
        },
        text: button.innerText,
        fits:
          button.scrollWidth <= button.clientWidth &&
          [...button.querySelectorAll('span')].every(
            (span) => span.scrollWidth <= span.clientWidth && span.scrollHeight <= span.clientHeight
          ),
        hasDuration: !!button.querySelector('[data-task-duration]'),
      };
    })
  );
  return rendered;
}

async function probe(build, artifacts) {
  const results = {};
  await createBackgroundTaskFixture({
    dist: build,
    proof: artifacts,
    tasksDir: join(sample, 'tasks'),
    prepare: ({ seedSessions }) => seedSessions(sessions),
    async drive({ origin, launchBrowser }) {
      for (const viewport of ['mobile', 'desktop']) {
        const mobile = viewport === 'mobile';
        const browser = await launchBrowser();
        const context = await browser.newContext({
          locale: 'zh-CN',
          viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
          isMobile: mobile,
          hasTouch: mobile,
          serviceWorkers: 'block',
          ignoreHTTPSErrors: true,
        });
        await blockOffsite(context, origin);
        const page = await context.newPage();
        page.setDefaultTimeout(15_000);
        page.on('pageerror', (error) => console.error('Page error:', error.message));
        results[viewport] = {};
        try {
          for (const session of sessions) {
            const panel = await openPanel(page, origin, session, mobile);
            const rendered = await readRows(panel);
            const rows = rendered.map(({ row }) => row);
            const { name } = session;
            if (name === '__all__') {
              const counts = Object.fromEntries(
                states.map((state) => [state, rows.filter((row) => row.state === state).length])
              );
              assert.equal(counts.failed, 3, viewport + ' failed group');
              assert.equal(counts.stopped, 4, viewport + ' stopped group');
              assert.ok(counts.running <= 2, viewport + ' running group');
              assert.equal(counts.ended, 1, viewport + ' ended group');
              for (const state of ['failed', 'stopped', 'running', 'ended', 'no_end_record']) {
                if (counts[state]) {
                  await expect(
                    panel.getByRole('heading', {
                      name: labels.state[state] + '（' + counts[state] + '）',
                    })
                  ).toBeVisible();
                }
              }
              results[viewport][name] = counts;
              await panel.evaluate((list) =>
                list.closest('[data-radix-scroll-area-viewport]')?.scrollTo(0, 0)
              );
              await capture(page, artifacts, viewport + '-all');
            } else {
              checkRows(name, rows, want[name]);
              results[viewport][name] = rows;
            }
            for (const { row, text, fits, hasDuration } of rendered) {
              assert.ok(text.includes(row.name), name + ' task name is visible');
              assert.ok(text.includes(labels.kind[row.kind]), name + ' task kind is visible');
              assert.ok(text.includes(labels.state[row.state]), name + ' task state is visible');
              assert.ok(fits, viewport + '/' + name + ' row text is clipped');
              if (want[name]?.webCannotDecide) {
                assert.ok(
                  text.includes('本轮开始于') && !hasDuration,
                  name + ' shows only the turn time'
                );
              }
            }
            if (mobile && name === 'bg-auto-timeout-failed') {
              await panel.locator(rowSelector).getByRole('button').click();
              const detail = page.getByTestId('background-task-detail');
              await expect(detail.getByText('输出文件已经不在了。', { exact: false })).toBeVisible({
                timeout: 15_000,
              });
              await expect(detail.getByText(rows[0].outputFile, { exact: true })).toBeVisible();
              await capture(page, artifacts, 'mobile-output-open');
            }
            if (mobile && name === 'agent-restart-stopped-unnamed') {
              await panel.locator(rowSelector).getByRole('button').click();
              await expect(
                page.getByText('会话未提供这个任务的可读输出来源。', { exact: false })
              ).toBeVisible();
            }
          }
        } catch (error) {
          await capture(page, artifacts, viewport + '-failure').catch(() => {});
          throw error;
        }
      }
    },
  });
  return results;
}

await mkdir(proof, { recursive: true });
await rm(join(proof, 'rows.json'), { force: true });
const results = await probe(dist, proof);
const negativeRoot = await mkdtemp(join(proof, '.negative-'));
try {
  const release = 'fa84e96c3fbe2a3d3db21101f0e000f0999b5f9c';
  const path = 'packages/components/src/lib/background-tasks.ts';
  const releaseClassifier = execFileSync('git', ['show', release + ':' + path], {
    cwd: resolve(import.meta.dirname, '../../..'),
    encoding: 'utf8',
  });
  const { build } = await import('vite');
  const negativeDist = join(negativeRoot, 'dist');
  let replaced = false;
  await build({
    root: resolve(import.meta.dirname, '..'),
    logLevel: 'warn',
    build: { outDir: negativeDist, emptyOutDir: true },
    plugins: [
      {
        name: 'bg-panel-release-classifier',
        enforce: 'pre',
        load(id) {
          if (!id.endsWith('/' + path)) return;
          replaced = true;
          return releaseClassifier;
        },
      },
    ],
  });
  assert.ok(replaced, 'negative build loads the release classifier');
  const negativeProof = join(proof, 'negative');
  try {
    await probe(negativeDist, negativeProof);
    assert.fail('release classifier unexpectedly passed the same browser check');
  } catch (error) {
    if (!(error instanceof RowsMismatch)) throw error;
    const message = release + ' failed as expected: ' + error.message;
    await writeFile(join(negativeProof, 'result.txt'), message + '\n');
    console.log(message);
  }
  results.negative_control = { ran: true, failed_as_expected: true };
  await writeFile(join(proof, 'rows.json'), JSON.stringify(results, null, 2) + '\n');
} finally {
  await rm(negativeRoot, { recursive: true, force: true });
}
console.log('bg-panel-truth-check OK');
