// @vitest-environment jsdom

import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { act } from 'react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FILE_PREVIEW_PROTOCOL_VERSION, type SessionId } from '@lody/shared';
import { FilePreviewService } from '../../../apps/cli/src/lib/file-preview/file-preview-service';
import { BackgroundTasksView } from '../src/components/sessions/background-tasks-panel';

const sessionId = 'test-session' as SessionId;
const i18n = createInstance();
await i18n.init({ lng: 'en', resources: { en: { translation: {} } } });
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let fileRead: Promise<unknown> | undefined;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  fileRead = undefined;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function renderTask(
  kind: 'shell' | 'subagent',
  output?: string,
  rawStatus?: string,
  source?: { path: string; workspace: string }
) {
  const tool =
    kind === 'shell'
      ? {
          type: 'tool_call',
          toolCallId: 'tool-shell',
          toolName: 'Bash',
          rawInput: { run_in_background: true, command: 'printf test' },
          content: output === undefined ? [] : [{ type: 'terminal_output', output }],
        }
      : undefined;
  const preview = source
    ? new FilePreviewService({
        resolveWorkspace: async () => ({
          ok: true,
          ownerSessionId: sessionId,
          workspaceRoot: source.workspace,
        }),
        extraRoots: [],
      })
    : undefined;
  const history = [
    {
      id: 'history-1',
      items: [
        ...(tool ? [tool] : []),
        {
          type: 'subagent_task',
          taskId: 'task-1',
          toolUseId: tool?.toolCallId,
          taskType: tool ? 'local_bash' : 'local_agent',
          description: 'Test task',
          status: rawStatus ? 'failed' : 'in_progress',
          ...(rawStatus ? { rawStatus } : {}),
          ...(source ? { output_file: source.path } : {}),
        },
      ],
    },
  ];
  act(() =>
    root.render(
      <I18nextProvider i18n={i18n}>
        <BackgroundTasksView
          sessionId={sessionId}
          history={history}
          requestOutputFile={
            preview
              ? (request) => {
                  const result = preview.previewFile({
                    ...request,
                    v: FILE_PREVIEW_PROTOCOL_VERSION,
                  });
                  fileRead = result;
                  return result;
                }
              : undefined
          }
        />
      </I18nextProvider>
    )
  );
}

function button(label: string) {
  const element = [...container.querySelectorAll('button')].find((entry) =>
    entry.textContent?.includes(label)
  );
  expect(element).toBeDefined();
  return element!;
}

function openTask() {
  act(() => button('Test task').click());
}

it('shows the last 200 synced terminal lines and updates when more output arrives', () => {
  const output = Array.from({ length: 201 }, (_, index) => `line ${index}\n`).join('');
  renderTask('shell', output);
  openTask();
  const terminal = container.querySelector<HTMLPreElement>('pre[data-task-output]')!;
  expect(terminal?.textContent?.trimEnd().split('\n')).toHaveLength(200);
  expect(terminal?.textContent).toMatch(/^line 1\n/);

  renderTask('shell', output + 'new line\n');
  expect(terminal?.textContent).toMatch(/^line 2\n/);
  expect(terminal?.textContent).toContain('new line');
  Object.defineProperty(terminal, 'scrollHeight', { value: 800 });
  terminal.scrollTop = 0;
  act(() => button('Scroll to bottom').click());
  expect(terminal.scrollTop).toBe(800);
});

it('refreshes a reported output file every two seconds and shows its last 200 lines', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'background-task-live-'));
  const path = join(workspace, 'task.output');
  const output = Array.from({ length: 201 }, (_, index) => `file line ${index}\n`).join('');
  try {
    await writeFile(path, output);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    renderTask('shell', 'historical terminal text', undefined, { path, workspace });
    openTask();
    await act(async () => {
      await fileRead;
    });
    expect(await fileRead).toMatchObject({ status: 'ok', kind: 'text' });
    const terminal = () => container.querySelector('pre[data-task-output]')?.textContent;
    expect(terminal()).toMatch(/^file line 1\n/);
    expect(terminal()?.trimEnd().split('\n')).toHaveLength(200);

    await appendFile(path, 'appended by task\n');
    await act(() => vi.advanceTimersByTimeAsync(1999));
    expect(terminal()).not.toContain('appended by task');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await fileRead;
    });
    expect(terminal()).toMatch(/^file line 2\n/);
    expect(terminal()).toContain('appended by task');
  } finally {
    vi.useRealTimers();
    await rm(workspace, { recursive: true });
  }
});

it('shows a stopped status only when history reports it and explains unavailable stop', () => {
  renderTask('shell');
  openTask();
  expect(button('Stop').disabled).toBe(true);
  expect(container.textContent).toContain('does not expose a task stop command');
  renderTask('shell', undefined, 'stopped');
  expect(container.textContent).toContain('Stopped');
});

it('disables subagent sending when task messaging is unavailable', () => {
  renderTask('subagent');
  openTask();
  expect(container.querySelector('textarea')).toBeTruthy();
  expect(button('Send').disabled).toBe(true);
  expect(container.textContent).toContain('does not expose direct subagent messaging');
});

it('explains why there is no readable output for a task with no output', () => {
  renderTask('shell');
  openTask();
  expect(container.textContent).toContain('This task has no readable output');
  expect(container.textContent).toContain('has not published a readable output source');
});
