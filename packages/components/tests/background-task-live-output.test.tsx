// @vitest-environment jsdom
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { act, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  BackgroundTaskControlRequestSchema,
  buildBackgroundTaskGuidance,
  parseClaudeBackgroundTaskResult,
  type SessionId,
} from '@lody/shared';
import { readBackgroundTaskOutput } from '../../../apps/cli/src/lib/background-task-output';
import { BackgroundTasksView } from '../src/components/sessions/background-tasks-panel';

const sessionId = 'fixture-session' as SessionId;
const bashId = 'b123abc';
const taskId = 'a123abc';
const agentId = 'a987def';

type Request = NonNullable<ComponentProps<typeof BackgroundTasksView>['requestTaskControl']>;
const i18n = createInstance();
await i18n.init({ lng: 'en', resources: { en: { translation: {} } } });

let fixtures: string;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let pending: ReturnType<Request> | undefined;

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const claudeTemp = join(tmpdir(), `claude-${process.getuid?.()}`);
  await mkdir(claudeTemp, { recursive: true });
  fixtures = await mkdtemp(join(claudeTemp, 'lody-verification-'));
  await mkdir(join(fixtures, 'tasks'));
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  pending = undefined;
});

afterEach(async () => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  await rm(fixtures, { recursive: true, force: true });
});

function toolResult(kind: 'shell' | 'agent') {
  const shell = kind === 'shell';
  const path = join(fixtures, 'tasks', `${shell ? bashId : taskId}.output`);
  const text = shell
    ? `Command running in background with ID: ${bashId}. Output is being written to: ${path}`
    : `Async agent launched successfully.\nagentId: ${agentId} (internal ID)\nOutput is being written to: ${path}`;
  const content = [{ type: 'content', content: { type: 'text', text } }];
  const history = [
    {
      id: 'assistant-turn',
      items: [
        {
          type: 'tool_call',
          toolCallId: 'toolu_fixture',
          toolName: shell ? 'Bash' : 'Agent',
          status: 'completed',
          rawInput: shell
            ? { run_in_background: true, command: 'printf fixture' }
            : { run_in_background: true, description: 'Fixture agent', prompt: 'Inspect files' },
          content,
        },
      ],
    },
  ];
  return { path, content, history, row: shell ? 'printf fixture' : 'Fixture agent' };
}

function button(label: string) {
  const element = [...document.querySelectorAll('button')].find((candidate) =>
    candidate.textContent?.includes(label)
  );
  expect(element, label).toBeDefined();
  if (!element) throw new Error(`Missing button: ${label}`);
  return element;
}

async function openTask(fixture: ReturnType<typeof toolResult>) {
  const guidance: string[] = [];
  const requestTaskControl: Request = (input) => {
    pending = (async () => {
      const request = BackgroundTaskControlRequestSchema.parse(input);
      const declared = parseClaudeBackgroundTaskResult(fixture.content);
      if (!declared) return { ok: false, error: 'No Claude task declaration' };
      if (request.action === 'capabilities') {
        return { ok: true, canStop: true, canSend: !!declared.agentId };
      }
      if (request.taskId !== declared.taskId) return { ok: false, error: 'Wrong task id' };
      if (request.action === 'output') {
        return {
          ok: true,
          output: await readBackgroundTaskOutput(declared.outputFile, request.cursor),
        };
      }
      const id = request.action === 'stop' ? declared.taskId : declared.agentId;
      if (!id) return { ok: false, error: 'No Agent recipient' };
      guidance.push(
        buildBackgroundTaskGuidance(
          request.action,
          id,
          request.action === 'send' ? request.text : undefined
        )
      );
      return { ok: true, requested: true };
    })();
    return pending;
  };
  await act(() =>
    root.render(
      <I18nextProvider i18n={i18n}>
        <BackgroundTasksView
          history={fixture.history}
          sessionId={sessionId}
          requestTaskControl={requestTaskControl}
        />
      </I18nextProvider>
    )
  );
  await act(async () => {
    button(fixture.row).click();
  });
  await act(async () => {
    await pending;
  });
  return guidance;
}

it('renders the Bash output tail and appends changes on the two-second poll', async () => {
  const fixture = toolResult('shell');
  await writeFile(fixture.path, `old prefix\n${'x'.repeat(64 * 1024)}\nfixture started\n`);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  await openTask(fixture);
  const output = () => container.querySelector('[data-task-output]')?.textContent;
  expect(container.textContent).toContain('Terminal output');
  expect(output()).toContain('fixture started');
  expect(output()).not.toContain('old prefix');
  await appendFile(fixture.path, 'fixture advanced\n');
  await act(() => vi.advanceTimersByTimeAsync(1999));
  expect(output()).not.toContain('fixture advanced');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
    await pending;
  });
  expect(output()).toContain('fixture started');
  expect(output()).toContain('fixture advanced');
});

it('renders the last ten JSONL tool calls with their arguments and result summaries', async () => {
  const fixture = toolResult('agent');
  const jsonl = Array.from({ length: 11 }, (_, index) => [
    {
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: `toolu_${index}`,
            name: 'Read',
            input: { file_path: `fixture-${index}.txt` },
          },
        ],
      },
    },
    {
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: `toolu_${index}`,
            content: [{ type: 'text', text: `Read result ${index}` }],
          },
        ],
      },
    },
  ])
    .flat()
    .map((line) => JSON.stringify(line))
    .join('\n');
  await writeFile(fixture.path, jsonl + '\n{"type":"assistant"');
  await openTask(fixture);
  expect(container.textContent).toContain('Recent 10 steps');
  expect(container.textContent).not.toContain('fixture-0.txt');
  expect(container.textContent).toContain('fixture-1.txt');
  expect(container.textContent).toContain('fixture-10.txt');
  expect(container.textContent).toContain('Read result 10');
  expect(container.textContent?.match(/fixture-\d+\.txt/g)).toHaveLength(10);
});

it('requests the right TaskStop and SendMessage arguments from the selected task', async () => {
  const fixture = toolResult('agent');
  await writeFile(fixture.path, '');
  const guidance = await openTask(fixture);
  act(() => button('Stop').click());
  expect(guidance).toEqual([]);
  await act(async () => {
    button('Confirm stop').click();
    await pending;
  });
  expect(guidance[0]).toBe('Call TaskStop with these arguments: {"task_id":"a123abc"}');
  expect(container.textContent).toContain('Stop requested');
  const textarea = container.querySelector('textarea');
  if (!textarea) throw new Error('Missing message input');
  const message = 'Continue with "fixture"\nthen report.';
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  act(() => {
    setValue?.call(textarea, message);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    button('Send').click();
    await pending;
  });
  expect(guidance[1]).toBe(
    'Call SendMessage with these arguments. Deliver the message verbatim: ' +
      '{"to":"a987def","message":"Continue with \\"fixture\\"\\nthen report."}'
  );
});

it('bounds filesystem reads and refuses an output link to an unrelated file', async () => {
  const { path } = toolResult('shell');
  await writeFile(path, 'a'.repeat(65_537));
  const first = await readBackgroundTaskOutput(path);
  expect(first).toEqual({ text: 'a'.repeat(65_536), cursor: 65_537, reset: true });
  await appendFile(path, '新');
  expect(await readBackgroundTaskOutput(path, first.cursor)).toEqual({
    text: '新',
    cursor: 65_540,
    reset: false,
  });
  await rm(path);
  const unrelated = join(fixtures, 'unrelated.txt');
  await writeFile(unrelated, 'fixture only');
  await symlink(unrelated, path);
  await expect(readBackgroundTaskOutput(path)).rejects.toThrow();
});
