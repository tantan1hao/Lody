// @vitest-environment jsdom

/**
 * Real-structure Claude background task sample (see fixtures/claude-bg-tasks,
 * distilled from a Claude Code 2.1.335 desktop transcript). The fixture goes
 * through the same conversion the machine runs on history sync — the ACP
 * extension's replay notification conversion, then buildHistoryReplayImport —
 * so the panel is judged against the persisted shape, not a hand-written one.
 */

import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  buildHistoryReplayImport,
  type FilePreviewV3Request,
  type FilePreviewV3Response,
  type SessionHistoryInput,
} from '@lody/shared';
import { toAcpNotifications } from '../../acp-extension-claude/src/acp-agent.js';
import { BackgroundTasksView } from '../src/components/sessions/background-tasks-panel';
import { collectBackgroundTasks } from '../src/lib/background-tasks';

const FIXTURE = join(process.cwd(), 'tests/fixtures/claude-bg-tasks');
const EXPECTED = JSON.parse(readFileSync(join(FIXTURE, 'expected.json'), 'utf8')) as {
  tasks: {
    task: string;
    kind: 'bash' | 'agent';
    description: string;
    end: 'completed' | 'failed' | 'killed' | 'running';
    exit_code: number | null;
    output_last_line: string;
  }[];
};

function buildSampleHistory(withTranscriptTimes: boolean): SessionHistoryInput[] {
  const client = {
    sessionUpdate: async () => {},
    requestPermission: async () => ({ outcome: { outcome: 'cancelled' as const } }),
    readTextFile: async () => ({ content: '' }),
    writeTextFile: async () => ({}),
  } as never;
  const logger = { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} } as never;
  const toolUseCache: Record<string, unknown> = {};
  const notifications: unknown[] = [];
  for (const line of readFileSync(join(FIXTURE, 'session.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)) {
    const record = JSON.parse(line);
    const content = record.message.content;
    if (content == null) continue;
    // The extension's replay loop stamps each notification with the transcript
    // record's own timestamp (packages/acp-extension-claude replaySessionHistory).
    const replayTimestamp =
      withTranscriptTimes && typeof record.timestamp === 'string' ? record.timestamp : undefined;
    const stamped = (notification: unknown) =>
      replayTimestamp ? { ...notification, timestamp: replayTimestamp } : notification;
    notifications.push(
      ...toAcpNotifications(
        content,
        record.message.role === 'assistant' ? 'assistant' : 'user',
        'sample-session',
        toolUseCache,
        client,
        logger,
        { registerHooks: false, clientCapabilities: {}, cwd: '/Users/sample/project' },
      ).map(stamped),
    );
  }
  return buildHistoryReplayImport(notifications as never, {
    provider: { cliType: 'builtin', agentType: 'claude' },
    acpSessionId: 'sample-session',
  }).history;
}

function filePreviewServer(missingFiles: ReadonlySet<string>) {
  return async (request: Omit<FilePreviewV3Request, 'v'>): Promise<FilePreviewV3Response> => {
    const name = basename(request.path);
    const file = join(FIXTURE, 'tasks', name);
    if (missingFiles.has(name) || !existsSync(file)) {
      return {
        status: 'error',
        v: 3,
        code: 'file_not_found',
        path: request.path,
      };
    }
    const text = readFileSync(file, 'utf8');
    const bytes = Buffer.byteLength(text);
    return {
      status: 'ok',
      v: 3,
      path: request.path,
      digest: 'sha256:' + createHash('sha256').update(text).digest('hex'),
      kind: 'text',
      content: { encoding: 'utf8-plain', text, rawBytes: bytes },
      sizeBytes: bytes,
    };
  };
}

const taskControl = async () => ({
  ok: false as const,
  error: 'This session has no output for that background task.',
});

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('Background tasks panel on the real Claude sample', () => {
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
  });

  const render = (history: SessionHistoryInput[], missingFiles = new Set<string>()) => {
    act(() => {
      root.render(
        createElement(BackgroundTasksView, {
          sessionId: '00000000-0000-4000-8000-0000000000a1',
          history: history as never,
          isClaudeSession: true,
          requestOutputFile: filePreviewServer(missingFiles),
          requestTaskControl: taskControl,
        })
      );
    });
  };

  const rowByDescription = (description: string) =>
    [...container.querySelectorAll('button')].find((button) =>
      button.textContent?.includes(description)
    );

  it('derives all 8 tasks from the replayed history with the expected statuses', () => {
    for (const withTranscriptTimes of [true, false]) {
      const tasks = collectBackgroundTasks(buildSampleHistory(withTranscriptTimes) as never);
      expect(tasks, withTranscriptTimes ? 'new machine data' : 'old machine data').toHaveLength(
        EXPECTED.tasks.length
      );
      for (const expected of EXPECTED.tasks) {
        const task = tasks.find(
          (candidate) =>
            candidate.nativeTaskId === expected.task ||
            (candidate.source === 'lifecycle' && candidate.id === expected.task)
        );
        expect(task, expected.task + ' recognized').toBeDefined();
        expect([task?.status, task?.exitCode], expected.task + ' status').toEqual([
          expected.end === 'running' ? 'running' : expected.end === 'killed' ? 'stopped' : expected.end,
          expected.exit_code ?? undefined,
        ]);
        expect(task?.kind, expected.task + ' kind').toBe(
          expected.kind === 'bash' ? 'shell' : 'subagent'
        );
        expect(task?.description, expected.task + ' description').toBe(expected.description);
        expect(task?.outputFile, expected.task + ' output file').toBe(
          '/tmp/claude-sample/tasks/' + expected.task + '.output'
        );
        expect(task?.startedAtMs, expected.task + ' start time').toBeDefined();
      }
    }
  });

  const expandCollapsibleSections = () => {
    // Day groups nest inside the History disclosure, so keep opening until
    // no closed trigger remains.
    for (let pass = 0; pass < 4; pass++) {
      const closed = [...container.querySelectorAll('button[aria-expanded="false"]')];
      if (closed.length === 0) break;
      for (const trigger of closed) {
        act(() => trigger.dispatchEvent(new MouseEvent('click', { bubbles: true })));
      }
    }
  };

  it('lists every task row with description, kind, status and start time', () => {
    render(buildSampleHistory(true));
    expandCollapsibleSections();
    const panel = container.querySelector('[data-testid="background-tasks-panel"]');
    expect(panel).not.toBeNull();
    const rows = EXPECTED.tasks.map((expected) => rowByDescription(expected.description));
    for (const row of rows) expect(row, 'task row').toBeTruthy();
    expect(new Set(rows).size).toBe(EXPECTED.tasks.length);
    for (const expected of EXPECTED.tasks) {
      const row = rowByDescription(expected.description);
      expect(row?.textContent, expected.task + ' row').toBeTruthy();
      expect(row?.textContent).toContain(
        expected.kind === 'bash' ? 'Background command' : 'Subagent'
      );
      const status =
        expected.end === 'running'
          ? 'Running'
          : expected.end === 'completed'
            ? 'Completed'
            : expected.end === 'killed'
              ? 'Stopped'
              : 'Failed';
      expect(row?.textContent).toContain(status);
      if (expected.exit_code !== null) {
        expect(row?.textContent).toContain('exit ' + expected.exit_code);
      }
    }
  });

  it('shows the failed command output with its error line', async () => {
    render(buildSampleHistory(true));
    const row = rowByDescription('示例后台命令 2');
    expect(row).toBeTruthy();
    act(() => row!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="background-task-detail"]')).not.toBeNull();
    });
    await vi.waitFor(() => {
      // The detail's Type field renders the kind label, not the labelling
      // function itself (a function child renders as nothing). Exact match:
      // the task summary also contains "Background command".
      const detail = container.querySelector('[data-testid="background-task-detail"]');
      const kindCell = [...(detail?.querySelectorAll('div') ?? [])].find(
        (div) => div.textContent === 'Background command'
      );
      expect(kindCell, 'detail kind cell shows the kind label').toBeTruthy();
    });
    await vi.waitFor(
      () => {
        const output = container.querySelector('[data-task-output]');
        expect(output?.textContent).toContain('error: sample failure (exit 2)');
      },
      { timeout: 4000 }
    );
  });

  it('keeps only the last 200 output lines in a scrollable area', async () => {
    const longOutput = Array.from(
      { length: 250 },
      (_, index) => 'long line ' + (index + 1)
    ).join('\n');
    const server = filePreviewServer(new Set());
    const requestLongOutput: typeof server = async (request) => {
      const result = await server(request);
      if (
        result.status === 'ok' &&
        basename(request.path) === 'bsample02.output'
      ) {
        const bytes = Buffer.byteLength(longOutput);
        return {
          ...result,
          digest: 'sha256:' + createHash('sha256').update(longOutput).digest('hex'),
          content: { encoding: 'utf8-plain', text: longOutput, rawBytes: bytes },
          sizeBytes: bytes,
        };
      }
      return result;
    };
    render(buildSampleHistory(true));
    act(() => {
      root.render(
        createElement(BackgroundTasksView, {
          sessionId: '00000000-0000-4000-8000-0000000000a1',
          history: buildSampleHistory(true) as never,
          isClaudeSession: true,
          requestOutputFile: requestLongOutput,
          requestTaskControl: taskControl,
        })
      );
    });
    const row = rowByDescription('示例后台命令 2');
    expect(row).toBeTruthy();
    act(() => row!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await vi.waitFor(() => {
      const output = container.querySelector('[data-task-output]');
      expect(output?.textContent).toContain('long line 250');
    });
    const output = container.querySelector('[data-task-output]');
    // The panel keeps the last 200 lines: line 50 fell off, line 51 survived.
    expect(output?.textContent).toContain('long line 51');
    expect(output?.textContent).not.toContain('long line 50');
    expect(output?.getAttribute('class')).toContain('overflow-auto');
  });

  it('says the output is gone when the output file no longer exists', async () => {
    render(buildSampleHistory(true), new Set(['bsample03.output']));
    expandCollapsibleSections();
    const row = rowByDescription('示例后台命令 3');
    expect(row).toBeTruthy();
    act(() => row!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await vi.waitFor(() => {
      expect(container.textContent).toContain('The output file is no longer available.');
    });
  });

  it('flips a running task to completed when its notification arrives', () => {
    const history = buildSampleHistory(true);
    render(history);
    expect(rowByDescription('示例后台命令 5')?.textContent).toContain('Running');
    // A live completion notification lands as a new user turn — no page refresh.
    const arrival = new Date('2026-12-06T09:00:00.000Z').toISOString();
    (history as unknown[]).push({
      id: 'sample-notification-bsample05',
      role: 'user',
      items: [
        {
          type: 'text',
          text: [
            '<task-notification>',
            '<task-id>bsample05</task-id>',
            '<tool-use-id>toolu_sample_05</tool-use-id>',
            '<output-file>/tmp/claude-sample/tasks/bsample05.output</output-file>',
            '<status>completed</status>',
            '<summary>Background command "示例后台命令 5" completed (exit code 0)</summary>',
            '</task-notification>',
          ].join('\n'),
        },
      ],
      timestamp: arrival,
      status: 'seen',
      read: true,
      finished: true,
      fileDiff: [],
    });
    act(() => {
      root.render(
        createElement(BackgroundTasksView, {
          sessionId: '00000000-0000-4000-8000-0000000000a1',
          history: [...history] as never,
          isClaudeSession: true,
          requestOutputFile: filePreviewServer(new Set()),
          requestTaskControl: taskControl,
        })
      );
    });
    expandCollapsibleSections();
    expect(rowByDescription('示例后台命令 5')?.textContent).toContain('Completed');
    expect(rowByDescription('示例后台命令 5')?.textContent).not.toContain('Running');
  });

  it('keeps the empty state for sessions without background tasks', () => {
    render([]);
    expect(container.textContent).toContain('No background tasks in this conversation yet.');
  });
});
