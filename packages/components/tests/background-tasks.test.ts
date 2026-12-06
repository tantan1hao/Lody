import { describe, expect, it } from 'vitest';
import {
  backgroundTaskDurationMs,
  collectBackgroundTasks,
  deriveToolCallStatus,
  formatBackgroundTaskDuration,
  sortBackgroundTasks,
  type BackgroundTask,
  type BackgroundTaskHistoryEntry,
} from '../src/lib/background-tasks';

const T0 = Date.UTC(2026, 10, 30, 9, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();

const entry = (
  id: string,
  items: unknown[],
  extra: Partial<BackgroundTaskHistoryEntry> = {}
): BackgroundTaskHistoryEntry => ({
  id,
  role: 'assistant',
  timestamp: iso(T0),
  finished: true,
  endedAt: T0 + 60_000,
  items,
  ...extra,
});

describe('collectBackgroundTasks', () => {
  it('merges a background Bash lifecycle with its spawning tool call', () => {
    const history = [
      entry('h1', [
        { type: 'text', text: 'starting' },
        {
          type: 'tool_call',
          toolCallId: 'tc-bash',
          status: 'completed',
          toolName: 'Bash',
          rawInput: {
            command: 'pnpm test --run\necho done',
            run_in_background: true,
            description: 'Run tests',
          },
        },
        {
          type: 'subagent_task',
          taskId: 'bg-1',
          status: 'in_progress',
          taskKind: 'background',
          taskType: 'local_bash',
          toolUseId: 'tc-bash',
          description: 'Run tests',
          startedAtEpochSeconds: T0 / 1000,
        },
      ]),
      entry('h2', [
        {
          type: 'subagent_task',
          taskId: 'bg-1',
          status: 'completed',
          endedAtEpochSeconds: T0 / 1000 + 90,
          summary: 'all green',
        },
      ]),
    ];
    const tasks = collectBackgroundTasks(history);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      id: 'bg-1',
      kind: 'shell',
      status: 'completed',
      name: 'Run tests',
      command: 'pnpm test --run\necho done',
      summary: 'all green',
      startedAtMs: T0,
      endedAtMs: T0 + 90_000,
      historyId: 'h1',
      source: 'lifecycle',
    });
  });

  it('uses the output path from a Claude Bash launch result for the same lifecycle task', () => {
    const history = [
      entry('h1', [
        {
          type: 'subagent_task',
          taskId: 'bg-1',
          status: 'in_progress',
          taskType: 'local_bash',
          toolUseId: 'bash',
        },
        {
          type: 'subagent_task',
          taskId: 'bg-2',
          status: 'in_progress',
          taskType: 'local_bash',
          toolUseId: 'bash',
        },
        {
          type: 'tool_call',
          toolCallId: 'bash',
          toolName: 'Bash',
          rawInput: { command: 'printf test' },
          content: [
            {
              type: 'terminal_output',
              output:
                'Command running in background with ID: bg-1. Output is being written to: logs/bash.output.',
            },
          ],
        },
      ]),
    ];
    const rows = collectBackgroundTasks(history);
    expect(rows.find((task) => task.id === 'bg-1')?.outputFile).toBe('logs/bash.output');
    expect(rows.find((task) => task.id === 'bg-2')?.outputFile).toBeUndefined();
  });

  it('keeps subagent identity and maps failed / killed lifecycle status', () => {
    const tasks = collectBackgroundTasks([
      entry('h1', [
        {
          type: 'tool_call',
          toolCallId: 'tc-task',
          status: 'in_progress',
          toolName: 'Task',
          rawInput: {
            prompt: 'Audit the auth module',
            subagent_type: 'reviewer',
            description: 'Audit auth',
          },
        },
        {
          type: 'subagent_task',
          taskId: 'sa-1',
          status: 'failed',
          rawStatus: 'killed',
          toolUseId: 'tc-task',
          subagentType: 'reviewer',
          error: 'stopped by user',
          usage: { totalTokens: 1200, toolUses: 3, durationMs: 5000 },
        },
      ]),
    ]);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      kind: 'subagent',
      status: 'stopped',
      rawStatus: 'killed',
      prompt: 'Audit the auth module',
      actor: 'reviewer',
      error: 'stopped by user',
      startedAtMs: T0,
      endedAtMs: T0 + 5000,
    });
  });

  it('drops housekeeping tasks and ignores ordinary tool calls', () => {
    const tasks = collectBackgroundTasks([
      entry('h1', [
        { type: 'subagent_task', taskId: 'ambient', status: 'in_progress', skipTranscript: true },
        {
          type: 'tool_call',
          toolCallId: 'tc-ls',
          status: 'completed',
          toolName: 'Bash',
          rawInput: { command: 'ls' },
        },
        {
          type: 'tool_call',
          toolCallId: 'tc-read',
          status: 'completed',
          toolName: 'Read',
          rawInput: { file_path: '/a' },
        },
        { type: 'subagent_task', taskId: 'bad' },
      ]),
    ]);
    expect(tasks).toEqual([]);
  });

  it('falls back to background tool calls without a lifecycle record', () => {
    const tasks = collectBackgroundTasks([
      entry('old', [
        {
          type: 'tool_call',
          toolCallId: 'tc-old-bg',
          status: 'completed',
          title: 'Bash',
          rawInput: { command: 'sleep 999', run_in_background: true },
        },
      ]),
      entry(
        'live',
        [
          {
            type: 'tool_call',
            toolCallId: 'tc-agent',
            status: 'in_progress',
            title: 'Agent',
            rawInput: { prompt: 'Explore repo\nthen report' },
          },
        ],
        { finished: false, endedAt: undefined, timestamp: iso(T0 + 120_000) }
      ),
    ]);
    expect(tasks.map((t) => [t.id, t.kind, t.status, t.name, t.historyId])).toEqual([
      ['tc-agent', 'subagent', 'running', 'Explore repo', 'live'],
      ['tc-old-bg', 'shell', 'unknown', 'sleep 999', 'old'],
    ]);
  });

  it('maps a Claude ACP session_id onto the child session', () => {
    const tasks = collectBackgroundTasks([
      entry('h1', [
        {
          type: 'tool_call',
          toolCallId: 'tc-task',
          status: 'in_progress',
          toolName: 'Task',
          rawInput: {
            prompt: 'Audit the auth module',
            description: 'Audit auth',
            session_id: 'child-from-input',
          },
        },
        {
          type: 'subagent_task',
          taskId: 'sa-child',
          status: 'in_progress',
          toolUseId: 'tc-task',
          description: 'Audit auth',
          session_id: 'child-session-1',
        },
      ]),
    ]);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.sessionId).toBe('child-session-1');
  });

  it('maps sessionId from Claude ACP _meta.lody.task when the lifecycle row omits it', () => {
    const tasks = collectBackgroundTasks([
      entry('h1', [
        {
          type: 'tool_call',
          toolCallId: 'tc-meta',
          status: 'in_progress',
          toolName: 'Task',
          rawInput: { prompt: 'Look around', description: 'Look' },
          _meta: { lody: { task: { sessionId: 'child-session-2' } } },
        },
      ]),
    ]);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      id: 'tc-meta',
      kind: 'subagent',
      sessionId: 'child-session-2',
    });
  });

  it('keeps a later Claude ACP session_id when the first lifecycle event had none', () => {
    const tasks = collectBackgroundTasks([
      entry('h1', [
        {
          type: 'subagent_task',
          taskId: 'sa-late',
          status: 'in_progress',
          description: 'Explore',
        },
      ]),
      entry('h2', [
        {
          type: 'subagent_task',
          taskId: 'sa-late',
          status: 'completed',
          session_id: 'child-session-3',
        },
      ]),
    ]);
    expect(tasks[0]?.sessionId).toBe('child-session-3');
  });
});

describe('deriveToolCallStatus', () => {
  it('judges status from the tool call and turn liveness', () => {
    expect(deriveToolCallStatus('shell', 'failed', true)).toBe('failed');
    expect(deriveToolCallStatus('shell', 'completed', true)).toBe('running');
    expect(deriveToolCallStatus('shell', 'completed', false)).toBe('unknown');
    expect(deriveToolCallStatus('subagent', 'completed', false)).toBe('completed');
    expect(deriveToolCallStatus('subagent', 'in_progress', true)).toBe('running');
    expect(deriveToolCallStatus('subagent', 'in_progress', false)).toBe('unknown');
  });
});

describe('sortBackgroundTasks', () => {
  const task = (
    id: string,
    status: BackgroundTask['status'],
    startedAtMs: number,
    endedAtMs?: number
  ) =>
    ({
      id,
      status,
      startedAtMs,
      endedAtMs,
      kind: 'shell',
      name: id,
      historyId: 'h',
      source: 'tool_call',
    }) as BackgroundTask;

  it('puts running first, newest first inside each group', () => {
    const sorted = sortBackgroundTasks([
      task('done-old', 'completed', 1, 2),
      task('run-old', 'running', 10),
      task('failed-new', 'failed', 3, 50),
      task('run-new', 'running', 20),
      task('unknown', 'unknown', 30),
    ]);
    expect(sorted.map((t) => t.id)).toEqual([
      'run-new',
      'run-old',
      'failed-new',
      'unknown',
      'done-old',
    ]);
  });
});

describe('duration helpers', () => {
  it('counts running tasks against now and prefers start/end for finished ones', () => {
    expect(backgroundTaskDurationMs({ status: 'running', startedAtMs: 1000 }, 61_000)).toBe(60_000);
    expect(
      backgroundTaskDurationMs({ status: 'completed', startedAtMs: 0, endedAtMs: 5000 }, 99_999)
    ).toBe(5000);
    expect(backgroundTaskDurationMs({ status: 'completed', usage: { durationMs: 42 } }, 0)).toBe(
      42
    );
    expect(backgroundTaskDurationMs({ status: 'unknown' }, 0)).toBeUndefined();
    expect(formatBackgroundTaskDuration(undefined)).toBe('—');
    expect(formatBackgroundTaskDuration(42_000)).toBe('42s');
    expect(formatBackgroundTaskDuration(125_000)).toBe('2m 5s');
    expect(formatBackgroundTaskDuration(3_725_000)).toBe('1h 2m');
  });
});
