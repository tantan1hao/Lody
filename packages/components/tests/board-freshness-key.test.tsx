// @vitest-environment jsdom
import { createInstance } from 'i18next';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import zhCN from '../../../locales/zh_CN.json';
import { BoardFreshness } from '../src/components/jiangong/board-freshness';

const i18n = createInstance();
const NOW = Date.parse('2026-12-06T12:00:00.000Z');
const MIN = 60_000;

type FixtureMachine = {
  id: string;
  wfBoard?: { at: number };
  wfBoardAt?: number;
};

function minutesAgo(minutes: number, unit: 's' | 'ms' = 'ms'): number {
  const ms = NOW - minutes * MIN;
  return unit === 's' ? Math.floor(ms / 1000) : ms;
}

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'zh_CN',
    fallbackLng: 'zh_CN',
    keySeparator: false,
    resources: { zh_CN: { translation: zhCN } },
    interpolation: { escapeValue: false },
    initImmediate: false,
  });
});

let host: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

async function renderFreshness(machines: FixtureMachine[]): Promise<string> {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <I18nextProvider i18n={i18n}>
        <BoardFreshness machines={machines} now={NOW} />
      </I18nextProvider>
    );
  });
  return host.textContent ?? '';
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await act(async () => root?.unmount());
  host?.remove();
  host = undefined;
  root = undefined;
});

it('reads the newer of wfBoardAt (seconds or ms) and wfBoard.at per machine', async () => {
  const text = await renderFreshness([
    { id: 'm1', wfBoard: { at: minutesAgo(30) }, wfBoardAt: minutesAgo(1, 's') },
  ]);
  expect(text).toContain('数据 1 分钟前');
  expect(text).not.toContain('数据旧');

  const msText = await renderFreshness([
    { id: 'm1', wfBoard: { at: minutesAgo(30, 's') }, wfBoardAt: minutesAgo(1) },
  ]);
  expect(msText).toContain('数据 1 分钟前');
  expect(msText).not.toContain('数据旧');
});

it('renders the legacy display unchanged when only wfBoard.at exists', async () => {
  const text = await renderFreshness([{ id: 'm1', wfBoard: { at: minutesAgo(3) } }]);
  expect(text).toContain('数据 3 分钟前');
  expect(text).not.toContain('数据旧');

  // An older heartbeat never drags a newer wfBoard.at backwards.
  const newerBlob = await renderFreshness([
    { id: 'm1', wfBoard: { at: minutesAgo(2) }, wfBoardAt: minutesAgo(45) },
  ]);
  expect(newerBlob).toContain('数据 2 分钟前');
  expect(newerBlob).not.toContain('数据旧');

  // No timestamps at all keeps the row hidden, as before.
  const hidden = await renderFreshness([{ id: 'm1' }]);
  expect(hidden).toBe('');
});

it('shows the stale refresh action only when both timestamps exceed ten minutes', async () => {
  const stale = await renderFreshness([
    { id: 'm1', wfBoard: { at: minutesAgo(30) }, wfBoardAt: minutesAgo(12) },
  ]);
  expect(stale).toContain('数据 12 分钟前');
  expect(stale).toContain('数据旧');
  expect(stale).toContain('刷新');

  const fresh = await renderFreshness([
    { id: 'm1', wfBoard: { at: minutesAgo(30) }, wfBoardAt: minutesAgo(1) },
  ]);
  expect(fresh).toContain('数据 1 分钟前');
  expect(fresh).not.toContain('数据旧');
  expect(fresh).not.toContain('刷新');
});

it('still reports the oldest machine across multiple machines', async () => {
  const text = await renderFreshness([
    { id: 'fresh', wfBoard: { at: minutesAgo(30) }, wfBoardAt: minutesAgo(1) },
    { id: 'old', wfBoard: { at: minutesAgo(30) } },
  ]);
  expect(text).toContain('数据 30 分钟前');
  expect(text).toContain('数据旧');
  expect(text).toContain('刷新');
});
