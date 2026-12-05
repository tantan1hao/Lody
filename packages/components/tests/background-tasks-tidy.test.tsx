// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { SessionId } from '@lody/shared';
import { initI18n } from '../src/i18n';
import { BackgroundTasksView } from '../src/components/sessions/background-tasks-panel';
import type { BackgroundTaskHistoryEntry } from '../src/lib/background-tasks';

const NOW = Date.UTC(2026, 11, 5, 12);
const HOUR = 3_600_000;
const sessionId = 'background-tasks-tidy-test' as SessionId;

function task(
  name: string,
  age: number,
  {
    status = 'completed',
    command,
    duration = 40_000,
    omitEnd = false,
  }: {
    status?: 'completed' | 'failed' | 'in_progress';
    command?: string;
    duration?: number;
    omitEnd?: boolean;
  } = {}
): BackgroundTaskHistoryEntry {
  const end = NOW - age;
  return {
    id: name,
    items: [
      ...(command
        ? [
            {
              type: 'tool_call',
              toolCallId: name,
              toolName: 'Bash',
              status: 'completed',
              rawInput: { command, description: name, run_in_background: true },
            },
          ]
        : []),
      {
        type: 'subagent_task',
        taskId: name,
        status,
        ...(command
          ? { taskKind: 'background', taskType: 'local_bash', toolUseId: name }
          : { description: name }),
        startedAtEpochSeconds: (end - duration) / 1000,
        ...(!omitEnd && status !== 'in_progress' ? { endedAtEpochSeconds: end / 1000 } : {}),
      },
    ],
  };
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeAll(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  await initI18n('en');
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

function render(history: readonly BackgroundTaskHistoryEntry[]) {
  act(() => root.render(<BackgroundTasksView sessionId={sessionId} history={history} />));
}

function click(label: string | RegExp) {
  const button = [...container.querySelectorAll('button')].find((element) =>
    typeof label === 'string'
      ? element.textContent?.includes(label)
      : label.test(element.textContent ?? '')
  );
  expect(button).toBeDefined();
  act(() => button?.click());
}

it('pins old failures above running tasks and moves recently finished rows into collapsed history as they age', () => {
  render([
    task('Still running', 2 * HOUR, { status: 'in_progress' }),
    task('One hour boundary', HOUR),
    task('Old completed task', HOUR + 1000),
    task('Needs attention', 48 * HOUR, { status: 'failed' }),
    task('Missing completion timestamp', 2 * HOUR, { omitEnd: true }),
  ]);
  const text = container.textContent ?? '';
  expect(text.indexOf('Needs attention')).toBeLessThan(text.indexOf('Still running'));
  expect(
    container.querySelector('button .text-status-danger')?.closest('button')?.textContent
  ).toContain('Needs attention');
  expect(text).toContain('One hour boundary');
  expect(text).toContain('History (2)');
  expect(text).not.toContain('Old completed task');
  expect(text).not.toContain('Missing completion timestamp');
  act(() => vi.advanceTimersByTime(1000));
  expect(container.textContent).not.toContain('One hour boundary');
  expect(container.textContent).toContain('History (3)');
});

it('only hides known short successful read-only Bash commands and prefers the tool description', () => {
  render([
    task('Read directory', 1000, { command: 'ls -la', duration: 29_999 }),
    task('Threshold query', 2000, { command: 'ls -la', duration: 30_000 }),
    task('Write operation', 3000, { command: 'touch report', duration: 1000 }),
    task('Writes via redirection', 4000, { command: 'ls > report', duration: 1000 }),
    task('Failed query', 5000, { status: 'failed', command: 'ls', duration: 1000 }),
  ]);
  expect(container.textContent).toContain('1 more quick query');
  expect(container.textContent).not.toContain('Read directory');
  for (const name of [
    'Threshold query',
    'Write operation',
    'Writes via redirection',
    'Failed query',
  ]) {
    expect(container.textContent).toContain(name);
  }
  click('1 more quick query');
  expect(container.textContent).toContain('Read directory');
});

it('expands 696 history tasks by day and keeps older rows unmounted until requested', () => {
  render(
    Array.from({ length: 696 }, (_, index) =>
      task(
        `Archive row #${String(index).padStart(3, '0')}`,
        (index < 695 ? 24 : 48) * HOUR + index * 1000
      )
    )
  );
  expect(container.textContent).toContain('History (696)');
  expect(container.textContent).not.toContain('Archive row');
  click('History (696)');
  expect(container.textContent).not.toContain('Archive row');
  click(/\(695\)/);
  expect(container.textContent).toContain('Archive row #000');
  expect(container.textContent).not.toContain('Archive row #694');
  expect(container.textContent).not.toContain('Archive row #695');
  const firstPage = container.querySelectorAll('button').length;
  click('Next page');
  expect(container.querySelectorAll('button').length).toBe(firstPage);
  expect(container.textContent).toContain('Archive row #025');
  expect(container.textContent).not.toContain('Archive row #000');
  expect(container.textContent).not.toContain('Archive row #694');
  click(/\(1\)/);
  expect(container.textContent).toContain('Archive row #695');
});
