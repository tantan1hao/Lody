// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MessageQueueItem, SessionId } from '@lody/shared';
import { MessageQueueDisplay } from '../src/components/sessions/message-queue/message-queue-display';
import { initI18n } from '../src/i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const sentAt = new Date('2026-12-05T06:41:00Z');
const guide = {
  id: 'guide-1',
  timestamp: sentAt.toISOString(),
  role: 'user',
  status: 'pending_apply',
  inputConfig: { prompt: '请先检查结果' },
} as const;
const queued = { $cid: 'queue-1', task: '普通排队消息' } as MessageQueueItem;
let view: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(async () => {
  await initI18n('zh_CN');
  vi.useFakeTimers();
  vi.setSystemTime(sentAt);
  view = document.createElement('div');
  document.body.append(view);
  root = createRoot(view);
});

afterEach(async () => {
  await act(async () => root.unmount());
  view.remove();
  vi.useRealTimers();
});

async function render(status: 'pending_apply' | 'processing', items = [queued]) {
  const steering = {
    history: [{ ...guide, status }],
    onQueue: () => undefined,
    onCancel: () => undefined,
  } as const;
  const noop = () => undefined;
  const props = { steering };
  await act(async () => {
    root.render(
      <MessageQueueDisplay
        {...props}
        sessionId={'session-test' as SessionId}
        items={items}
        onRemove={noop}
        onReorder={noop}
        onEditStart={noop}
        onEditCancel={noop}
        onEditSave={noop}
        onSteer={noop}
      />
    );
  });
}

it('shows an in-flight guide separately from the queued message count', async () => {
  await render('pending_apply');
  expect(view.textContent).toContain('引导中·将在当前步骤结束后送达');
  expect(view.textContent).toMatch(/接下来\s*1 条待发送/);
  expect(view.textContent).toContain(guide.inputConfig.prompt);
  expect(view.textContent).not.toMatch(/接下来\s*2 条待发送/);
});

it('removes the guide notice when its delivery is confirmed', async () => {
  await render('pending_apply', []);
  expect(view.textContent).toContain('引导中');
  expect(view.textContent).not.toContain('待发送');
  await render('processing', []);
  expect(view.textContent).toBe('');
});

it('keeps an applied guide out of the timeout notice for 120 seconds', async () => {
  await render('processing', []);
  await act(async () => vi.advanceTimersByTime(120_000));
  expect(view.textContent).toBe('');
  expect(view.textContent).not.toContain('引导未送达');
  expect(view.textContent).not.toContain(guide.inputConfig.prompt);
});

it('shows failure and both recovery actions at 120 seconds', async () => {
  await render('pending_apply', []);
  await act(async () => vi.advanceTimersByTime(119_999));
  expect(view.textContent).toContain('引导中');
  await act(async () => vi.advanceTimersByTime(1));
  expect(view.textContent).toContain('引导未送达');
  expect([...view.querySelectorAll('button')].map((button) => button.textContent)).toEqual([
    '改为排队',
    '取消',
  ]);
});
