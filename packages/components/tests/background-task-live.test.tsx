// @vitest-environment jsdom

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { transferableAbortController } from 'node:util';
import { act, type ComponentProps } from 'react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { FILE_PREVIEW_PROTOCOL_VERSION, type SessionId } from '@lody/shared';
import { FilePreviewService } from '../../../apps/cli/src/lib/file-preview/file-preview-service';
import {
  agent as acpAgent,
  client as acpClient,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ClientContext,
} from '../../../apps/cli/node_modules/@agentclientprotocol/sdk';
import { query } from '../../../apps/cli/node_modules/@anthropic-ai/claude-agent-sdk';
import { registerClaudeSubagentCancel } from '../../acp-extension-claude/src/subagent-cancel';
import { Pushable } from '../../acp-extension-claude/src/utils';
import { BackgroundTasksView } from '../src/components/sessions/background-tasks-panel';

const sessionId = 'test-session' as SessionId;
type RequestTaskControl = NonNullable<
  ComponentProps<typeof BackgroundTasksView>['requestTaskControl']
>;
const stopMethod = '_lody/subagents/cancel';
const sendMethod = '_lody/subagents/send';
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
  source?: { path: string; workspace: string },
  requestTaskControl?: RequestTaskControl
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
          requestTaskControl={requestTaskControl}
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

function button(label: string, partial = false) {
  const element = [...document.querySelectorAll('button')].find((entry) =>
    partial ? entry.textContent?.includes(label) : entry.textContent?.trim() === label
  );
  expect(element, `button "${label}"`).toBeDefined();
  return element!;
}

function openTask() {
  act(() => button('Test task', true).click());
}

function acpStreams() {
  const toAgent = new TransformStream<Uint8Array, Uint8Array>();
  const toClient = new TransformStream<Uint8Array, Uint8Array>();
  return {
    agent: ndJsonStream(toClient.writable, toAgent.readable),
    client: ndJsonStream(toAgent.writable, toClient.readable),
  };
}

function taskControl(connection: ClientContext) {
  let pending: ReturnType<RequestTaskControl> | undefined;
  const request: RequestTaskControl = (input) => {
    pending = (async () => {
      if (input.action === 'capabilities') {
        const result = await connection.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {},
        });
        const advertised = result.agentCapabilities?._meta?.lody as
          | { subagents?: { cancel?: boolean; send?: boolean } }
          | undefined;
        return {
          ok: true,
          canStop: advertised?.subagents?.cancel === true,
          canSend: advertised?.subagents?.send === true,
        };
      }
      const { action, ...params } = input;
      if (action === 'stop') {
        await connection.request(stopMethod, params);
      } else {
        const result = await connection.request<{ ok: boolean; error?: string }>(
          sendMethod,
          params
        );
        if (!result.ok) return { ok: false, error: result.error ?? 'Delivery not acknowledged' };
      }
      return { ok: true };
    })();
    return pending;
  };
  return {
    request,
    async flush() {
      await act(async () => {
        await pending;
      });
    },
  };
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
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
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

it('stops the selected task process through Claude ACP only after the user confirms', async () => {
  const fixture = spawn(
    process.execPath,
    [
      '-e',
      `
    const { spawn } = require('node:child_process');
    const { createInterface } = require('node:readline');
    const task = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
      env: {},
      stdio: 'ignore',
    });
    process.send(task.pid);
    function shutdown() {
      if (task.exitCode !== null || task.signalCode !== null) process.exit(0);
      task.once('exit', () => process.exit(0));
      task.kill();
    }
    process.on('SIGTERM', shutdown);
    const input = createInterface({ input: process.stdin });
    input.on('close', shutdown);
    input.on('line', (line) => {
      const { type, request, request_id } = JSON.parse(line);
      if (type !== 'control_request') return;
      function respond(subtype, payload) {
        process.stdout.write(JSON.stringify({
          type: 'control_response',
          response: { subtype, request_id, ...payload },
        }) + '\\n');
      }
      if (request.subtype === 'initialize') {
        respond('success', { response: {} });
      } else if (request.subtype === 'stop_task' && request.task_id === 'task-1') {
        task.once('exit', () => respond('success', { response: {} }));
        task.kill();
      } else {
        respond('error', { error: 'Unexpected task or SDK request' });
      }
    });
  `,
    ],
    { env: {}, stdio: ['pipe', 'pipe', 'inherit', 'ipc'] }
  );
  const fixtureExit = once(fixture, 'exit');
  let liveQuery: ReturnType<typeof query> | undefined;
  const nodeAbortController = transferableAbortController();
  // The Node SDK passes its signals to node:events, which rejects jsdom's AbortSignal.
  vi.stubGlobal('AbortController', nodeAbortController.constructor);
  try {
    const ready = once(fixture, 'message');
    const sdkQuery = query({
      prompt: new Pushable(),
      options: {
        abortController: nodeAbortController,
        persistSession: false,
        spawnClaudeCodeProcess: () => fixture,
      },
    });
    liveQuery = sdkQuery;
    const [pid] = (await Promise.race([
      ready,
      fixtureExit.then(() => {
        throw new Error('The SDK fixture exited before reporting the task PID');
      }),
    ])) as [number];
    const server = registerClaudeSubagentCancel(
      acpAgent().onRequest(methods.agent.initialize, () => ({
        protocolVersion: PROTOCOL_VERSION,
        authMethods: [],
        agentCapabilities: { _meta: { lody: { subagents: { version: 1, cancel: true } } } },
      })),
      (id) =>
        id === 'test-session'
          ? { query: sdkQuery, liveBackgroundTasks: new Map([['task-1', {}]]) }
          : undefined
    );
    const streams = acpStreams();
    const agent = server.connect(streams.agent);
    try {
      await acpClient().connectWith(streams.client, async (connection) => {
        const control = taskControl(connection);
        renderTask('shell', undefined, undefined, undefined, control.request);
        openTask();
        await control.flush();
        expect(button('Stop').disabled).toBe(false);
        act(() => button('Stop').click());
        await control.flush();
        expect(process.kill(pid, 0)).toBe(true);
        expect(container.textContent).not.toContain('Stopped');
        act(() => button('Confirm stop').click());
        await control.flush();
        expect(container.textContent).toContain('Stopped');
        expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
      });
    } finally {
      agent.close();
    }
  } finally {
    try {
      liveQuery?.close();
      fixture.kill();
      await fixtureExit;
    } finally {
      vi.unstubAllGlobals();
    }
  }
});

it('shows a stopped status when history already reports it', () => {
  renderTask('shell', undefined, 'stopped');
  openTask();
  expect(container.textContent).toContain('Stopped');
});

it.each([true, false])(
  'uses the advertised send capability (%s) for a running subagent',
  async (canSend) => {
    let inbox: { sessionId: string; taskId: string; text: string } | undefined;
    const server = acpAgent().onRequest(methods.agent.initialize, () => ({
      protocolVersion: PROTOCOL_VERSION,
      authMethods: [],
      agentCapabilities: { _meta: { lody: { subagents: { version: 1, send: canSend } } } },
    }));
    if (canSend) {
      server.onRequest(
        sendMethod,
        z.object({ sessionId: z.string(), taskId: z.string(), text: z.string() }).strict(),
        ({ params }) => {
          inbox = params;
          return { ok: true };
        }
      );
    }
    const streams = acpStreams();
    const agent = server.connect(streams.agent);
    try {
      await acpClient().connectWith(streams.client, async (connection) => {
        const control = taskControl(connection);
        renderTask('subagent', undefined, undefined, undefined, control.request);
        openTask();
        await control.flush();
        const textarea = container.querySelector('textarea')!;
        expect(textarea.disabled).toBe(!canSend);
        if (!canSend) {
          expect(button('Send').disabled).toBe(true);
          expect(container.textContent).toContain('does not expose direct subagent messaging');
          return;
        }
        const setValue = Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value'
        )!.set!;
        act(() => {
          setValue.call(textarea, '请只回复收到');
          textarea.dispatchEvent(new Event('input', { bubbles: true }));
        });
        expect(button('Send').disabled).toBe(false);
        act(() => button('Send').click());
        await control.flush();
        expect(inbox).toEqual({
          sessionId: 'test-session',
          taskId: 'task-1',
          text: '请只回复收到',
        });
        expect(container.textContent).toContain('Sent');
      });
    } finally {
      agent.close();
    }
  }
);

it('explains why there is no readable output for a task with no output', () => {
  renderTask('shell');
  openTask();
  expect(container.textContent).toContain('This task has no readable output');
  expect(container.textContent).toContain('has not published a readable output source');
});
