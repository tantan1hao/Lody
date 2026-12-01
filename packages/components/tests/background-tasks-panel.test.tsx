// @vitest-environment jsdom

import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import type { SessionId } from '@lody/shared';

const docState = vi.hoisted(() => ({
  history: [] as unknown[],
}));

const history = [
  {
    id: 'h-old',
    role: 'assistant',
    timestamp: new Date(Date.now() - 600_000).toISOString(),
    finished: true,
    endedAt: Date.now() - 500_000,
    items: [
      {
        type: 'tool_call',
        toolCallId: 'tc-done',
        status: 'completed',
        toolName: 'Task',
        rawInput: { prompt: 'Review the diff carefully', description: 'Review diff' },
      },
    ],
  },
  {
    id: 'h-live',
    role: 'assistant',
    timestamp: new Date(Date.now() - 5_000).toISOString(),
    items: [
      {
        type: 'tool_call',
        toolCallId: 'tc-bg',
        status: 'completed',
        toolName: 'Bash',
        rawInput: {
          command: 'pnpm build && pnpm test',
          run_in_background: true,
          description: 'Build and test',
        },
      },
    ],
  },
];

vi.mock('../src/hooks/use-session-doc', () => ({
  useSessionDoc: () => ({ doc: { history: docState.history } }),
}));

const { BackgroundTasksPanel } = await import('../src/components/sessions/background-tasks-panel');
const { SCROLL_TO_HISTORY_EVENT } = await import('../src/lib/background-tasks');

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('BackgroundTasksPanel', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    docState.history = history;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('lists running before finished and opens detail with jump-back', () => {
    const onJump = vi.fn();
    const heard: unknown[] = [];
    const listener = (event: Event) => heard.push((event as CustomEvent).detail);
    window.addEventListener(SCROLL_TO_HISTORY_EVENT, listener);

    act(() => {
      root.render(
        createElement(BackgroundTasksPanel, {
          sessionId: 'session-1' as SessionId,
          onJumpToHistory: onJump,
        })
      );
    });

    const rows = [...container.querySelectorAll('[data-testid="background-tasks-panel"] button')];
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining('Build and test'),
      expect.stringContaining('Review diff'),
    ]);
    expect(container.textContent).toMatch(/Running/);
    expect(container.textContent).toMatch(/Finished/);

    act(() => (rows[0] as HTMLButtonElement).click());
    const detail = container.querySelector('[data-testid="background-task-detail"]');
    expect(detail?.textContent).toContain('pnpm build && pnpm test');

    const jump = [...(detail?.querySelectorAll('button') ?? [])].find((b) =>
      b.textContent?.includes('Jump to message')
    );
    act(() => jump?.click());
    expect(heard).toEqual([{ sessionId: 'session-1', historyId: 'h-live' }]);
    expect(onJump).toHaveBeenCalledWith('h-live');
    window.removeEventListener(SCROLL_TO_HISTORY_EVENT, listener);
  });

  it('opens the child session named by Claude ACP task metadata', () => {
    docState.history = [
      {
        id: 'h-child',
        role: 'assistant',
        timestamp: new Date().toISOString(),
        items: [
          {
            type: 'subagent_task',
            taskId: 'sa-open',
            status: 'in_progress',
            description: 'Inspect auth',
            session_id: 'child-session-9',
          },
        ],
      },
    ];
    const onOpenSession = vi.fn();
    act(() => {
      root.render(
        createElement(BackgroundTasksPanel, {
          sessionId: 'session-1' as SessionId,
          onOpenSession,
        })
      );
    });

    const row = [...container.querySelectorAll('[data-testid="background-tasks-panel"] button')].find(
      (button) => button.textContent?.includes('Inspect auth')
    );
    expect(row).toBeTruthy();
    act(() => (row as HTMLButtonElement).click());
    expect(onOpenSession).toHaveBeenCalledWith('child-session-9');
    expect(container.querySelector('[data-testid="background-task-detail"]')).toBeNull();
  });
});
