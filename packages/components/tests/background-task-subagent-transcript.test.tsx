// @vitest-environment jsdom

import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import type { SessionId } from '@lody/shared';

const docState = vi.hoisted(() => ({
  history: [] as unknown[],
}));

const TRANSCRIPT_JSONL = [
  JSON.stringify({
    type: 'user',
    message: { role: 'user', content: 'Map the full login flow of the project.' },
  }),
  JSON.stringify({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'I should read the auth module first.' },
        { type: 'text', text: 'I will read the login module first.' },
        {
          type: 'tool_use',
          id: 'toolu_inner_read',
          name: 'Read',
          input: { file_path: 'src/auth.ts' },
        },
      ],
    },
  }),
  JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_inner_read',
          content: 'export function login() {}',
        },
      ],
    },
  }),
  JSON.stringify({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'The auth flow is mapped.' }],
    },
  }),
].join('\n');

vi.mock('../src/hooks/use-session-doc', () => ({
  useSessionDoc: () => ({ doc: { history: docState.history } }),
}));

const { setSessionFileGetLoader } = await import('../src/lib/session-file-download');
const { BackgroundTasksPanel } = await import('../src/components/sessions/background-tasks-panel');

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('background task subagent transcript', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    setSessionFileGetLoader(null);
  });

  it('shows the subagent conversation in the task detail', async () => {
    docState.history = [
      {
        id: 'h-subagent',
        role: 'assistant',
        timestamp: new Date().toISOString(),
        items: [
          {
            type: 'tool_call',
            toolCallId: 'toolu_task1',
            status: 'completed',
            toolName: 'Task',
            rawInput: { prompt: 'Map the auth flow', subagent_type: 'Explore' },
          },
          {
            type: 'subagent_task',
            taskId: 'sa-1',
            status: 'completed',
            toolUseId: 'toolu_task1',
            description: 'Explore auth',
            summary: 'Auth mapped',
          },
        ],
      },
    ];
    setSessionFileGetLoader(async () => ({
      status: 'ok',
      fileId: 'claude-subagent-toolu_task1',
      mimeType: 'application/octet-stream',
      sizeBytes: TRANSCRIPT_JSONL.length,
      offset: 0,
      byteLength: TRANSCRIPT_JSONL.length,
      eof: true,
      data: btoa(TRANSCRIPT_JSONL),
    }));

    act(() => {
      root.render(createElement(BackgroundTasksPanel, { sessionId: 'session-1' as SessionId }));
    });

    const row = [
      ...container.querySelectorAll('[data-testid="background-tasks-panel"] button'),
    ].find((button) => button.textContent?.includes('Explore auth'));
    expect(row).toBeTruthy();

    await act(async () => {
      row?.click();
    });

    const detail = container.querySelector('[data-testid="background-task-detail"]');
    expect(detail).toBeTruthy();

    const transcript = container.querySelector('[data-testid="subagent-transcript"]');
    expect(transcript).toBeTruthy();
    expect(transcript?.textContent).toContain('Map the full login flow of the project.');
    expect(transcript?.textContent).toContain('I will read the login module first.');
    expect(transcript?.textContent).toContain('Read');
    expect(transcript?.textContent).toContain('src/auth.ts');
    expect(transcript?.textContent).toContain('export function login() {}');
    expect(transcript?.textContent).toContain('The auth flow is mapped.');
    expect(container.querySelectorAll('[data-testid="subagent-transcript-tool"]').length).toBe(1);
    expect(
      container.querySelectorAll('[data-testid="subagent-transcript-tool-result"]').length
    ).toBe(1);
  });

  it('shows the unavailable hint when no transcript was archived', async () => {
    docState.history = [
      {
        id: 'h-subagent-missing',
        role: 'assistant',
        timestamp: new Date().toISOString(),
        items: [
          {
            type: 'subagent_task',
            taskId: 'sa-2',
            status: 'completed',
            toolUseId: 'toolu_task2',
            description: 'Explore billing',
          },
        ],
      },
    ];
    setSessionFileGetLoader(async () => ({
      status: 'not_found',
      message: 'Session file not found: claude-subagent-toolu_task2',
    }));

    act(() => {
      root.render(createElement(BackgroundTasksPanel, { sessionId: 'session-1' as SessionId }));
    });

    const row = [
      ...container.querySelectorAll('[data-testid="background-tasks-panel"] button'),
    ].find((button) => button.textContent?.includes('Explore billing'));
    expect(row).toBeTruthy();

    await act(async () => {
      row?.click();
    });

    expect(container.querySelector('[data-testid="subagent-transcript"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="background-task-detail"]')?.textContent
    ).toContain('The subagent conversation is not available on this machine yet.');
  });
});
