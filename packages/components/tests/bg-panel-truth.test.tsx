// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { BackgroundTasksView } from '../src/components/sessions/background-tasks-panel';
import type { BackgroundTaskHistoryEntry } from '../src/lib/background-tasks';
import want from './fixtures/bg-panel-truth/want.json';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const readHistory = (name: string): BackgroundTaskHistoryEntry[] =>
  JSON.parse(
    readFileSync(join(process.cwd(), `tests/fixtures/bg-panel-truth/${name}.json`), 'utf8')
  );

function withPanel(history: BackgroundTaskHistoryEntry[], check: (panel: HTMLElement) => void) {
  const panel = document.createElement('div');
  document.body.append(panel);
  const root = createRoot(panel);
  try {
    act(() =>
      root.render(
        <BackgroundTasksView
          sessionId="00000000-0000-4000-8000-0000000000a1"
          history={history}
          isClaudeSession
        />
      )
    );
    for (let depth = 0; depth < 4; depth++) {
      const closed = panel.querySelectorAll<HTMLButtonElement>('button[aria-expanded="false"]');
      if (!closed.length) break;
      act(() => closed.forEach((button) => button.click()));
    }
    check(panel);
  } finally {
    act(() => root.unmount());
    panel.remove();
  }
}

const taskRows = (panel: HTMLElement) => [
  ...panel.querySelectorAll<HTMLElement>('[data-background-task-row]'),
];

it.each(Object.entries(want))('%s matches the rendered task rows', (name, expected) => {
  withPanel(readHistory(name), (panel) => {
    const rows = taskRows(panel);
    if ('rows' in expected) expect(rows).toHaveLength(expected.rows);
    if ('rowsIn' in expected) expect(expected.rowsIn).toContain(rows.length);
    for (const row of rows) {
      const { taskState, taskKind, taskExitCode, taskHasOutput, taskOutputFile, taskName } =
        row.dataset;
      if ('state' in expected) expect(taskState).toBe(expected.state);
      if ('stateIn' in expected) expect(expected.stateIn).toContain(taskState);
      if ('stateIfListed' in expected) expect(taskState).toBe(expected.stateIfListed);
      if (!('webCannotDecide' in expected)) expect(taskState).not.toBe('running');
      if ('kind' in expected) expect(taskKind).toBe(expected.kind);
      if ('exitCode' in expected) expect(taskExitCode).toBe(String(expected.exitCode));
      if ('hasOutput' in expected) expect(taskHasOutput).toBe(String(expected.hasOutput));
      if ('outputFileEndsWith' in expected)
        expect(taskOutputFile?.endsWith(expected.outputFileEndsWith)).toBe(true);
      if ('name' in expected) {
        expect(taskName).toBe(expected.name);
        expect(taskOutputFile).toBeUndefined();
        act(() => row.querySelector('button')?.click());
        expect(panel.textContent).toContain(
          'This session has not published a readable output source'
        );
      }
      if ('webCannotDecide' in expected) {
        expect(row.textContent).toContain('Turn started');
        expect(row.querySelector('[data-task-duration]')).toBeNull();
      }
    }
  });
});

it('groups the combined history by the displayed outcome', () => {
  withPanel(Object.keys(want).flatMap(readHistory), (panel) => {
    const states = taskRows(panel).map((row) => row.dataset.taskState);
    expect(states.filter((state) => state === 'failed')).toHaveLength(3);
    expect(states.filter((state) => state === 'stopped')).toHaveLength(4);
    expect(states.filter((state) => state === 'running')).toHaveLength(2);
  });
});

it('uses structured launch data and status in preference to old notice text', () => {
  const taskId = 'structured-task';
  const lifecyclePath = '/tmp/claude-sample/tasks/structured-task.output';
  withPanel(
    [
      {
        id: 'structured-turn',
        finished: true,
        items: [
          {
            type: 'tool_call',
            toolName: 'Bash',
            toolCallId: 'structured-call',
            status: 'completed',
            rawOutput: {
              backgroundTaskId: taskId,
              outputFile: '/tmp/old-location/tasks/structured-task.output',
            },
            content: [
              {
                type: 'terminal_output',
                output:
                  'Command running in background with ID: old. Output is being written to: /tmp/tasks/old.output.',
              },
            ],
          },
          {
            type: 'subagent_task',
            taskId,
            toolUseId: 'structured-call',
            rawStatus: 'killed',
            status: 'failed',
            summary: 'Background command "old" failed with exit code 1',
            outputFile: lifecyclePath,
          },
        ],
      },
    ],
    (panel) => {
      const rows = taskRows(panel);
      expect(rows).toHaveLength(1);
      expect(rows[0].dataset).toMatchObject({
        taskId,
        taskState: 'stopped',
        taskOutputFile: lifecyclePath,
      });
    }
  );
});

it('keeps a resumed completion successful when an earlier event has an error', () => {
  const history = readHistory('agent-resumed-completed');
  const start = history[0];
  const task = start?.items?.find(
    (item): item is { type: 'subagent_task'; taskId: string } =>
      typeof item === 'object' &&
      item !== null &&
      'type' in item &&
      item.type === 'subagent_task' &&
      'taskId' in item &&
      typeof item.taskId === 'string'
  );
  expect(task).toBeDefined();
  withPanel(
    [
      {
        id: 'previous-lifecycle-event',
        items: [{ ...task, status: 'failed', error: 'Previous attempt error' }],
      },
      ...history,
    ],
    (panel) => {
      const rows = taskRows(panel);
      expect(rows).toHaveLength(1);
      expect(rows[0].dataset.taskState).toBe('completed');
      act(() => rows[0].querySelector('button')?.click());
      expect(panel.textContent).not.toContain('Previous attempt error');
    }
  );
});
