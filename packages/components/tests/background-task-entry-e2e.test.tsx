// @vitest-environment jsdom
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from '@tanstack/react-router';
import { createLocalPlatformProvider, createStaticStore } from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import {
  applyNotificationOnHistory,
  BackgroundTaskControlRequestSchema,
  buildBackgroundTaskGuidance,
  getSessionRoomId,
  type AcpSessionNotification,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { createStore, Provider } from 'jotai';
import { LoroDoc } from 'loro-crdt';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readBackgroundTaskOutput } from '../../../apps/cli/src/lib/background-task-output';
import { resolveBackgroundTaskSourceFromHistory } from '../../../apps/cli/src/lib/background-task-source';
import { userAtom, runtimeInitializingAtom, setWorkspaceContextAtom } from '../src/atoms';
import { docMetaCacheReadyAtom, sessionMetaCacheAtom } from '../src/atoms/doc-meta';
import { runtimeAtom, type SessionDocStore, type WorkspaceRuntime } from '../src/atoms/runtime';
import SessionDetail from '../src/components/sessions/session-detail';
import { ForceMobileLayoutProvider } from '../src/hooks/use-mobile';
import { createLodyAuthClient } from '../src/lib/auth';
import { LocalPlatformAuthProvider } from '../src/providers/local-platform-auth-provider';
import zh from '../../../locales/zh_CN.json';

vi.hoisted(() => {
  // Monaco probes this browser API at import time even when no editor opens.
  Object.defineProperty(document, 'queryCommandSupported', {
    configurable: true,
    value: () => false,
  });
});

const session: SessionMeta = {
  id: 'fixture-task-session' as SessionMeta['id'],
  machineId: 'fixture-task-machine' as SessionMeta['machineId'],
  createdAt: '2026-01-01T00:00:00.000Z',
  userId: 'fixture-owner',
  title: 'Background task fixture',
  cliType: 'builtin',
  agentType: 'claude',
  status: { type: 'idle' },
};
const bashId = 'b123abc';
const taskId = 'a123abc';
const agentId = 'a987def';
const message = 'Continue with "fixture"\nthen report.';
const roomId = getSessionRoomId(session.id);
const i18n = createInstance();
await i18n.init({
  lng: 'zh_CN',
  resources: { zh_CN: { translation: zh } },
  keySeparator: false,
});
const platform = createLocalPlatformProvider({
  session: createStaticStore({ status: 'unauthenticated' }),
  workspaces: createStaticStore({ status: 'ready', workspaces: [], activeWorkspaceId: null }),
});
const authClient = createLodyAuthClient();

function launch(
  toolName: 'Bash' | 'Agent',
  title: string,
  rawInput: Record<string, unknown>,
  rawOutput: string
): AcpSessionNotification[] {
  const toolCallId = `toolu_${toolName}`;
  const _meta = { lody: { toolName }, claudeCode: { toolName } };
  return [
    {
      sessionId: 'fixture-acp',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId,
        title,
        kind: toolName === 'Bash' ? 'execute' : 'think',
        status: 'in_progress',
        rawInput,
        _meta,
      },
    },
    {
      sessionId: 'fixture-acp',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: 'completed',
        rawOutput,
        _meta,
      },
    },
  ];
}

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
let directory: string;
let bashFile: string;
let pendingOutput: ReturnType<WorkspaceRuntime['requestBackgroundTaskControl']> | undefined;
let prompts: string[];

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  const claudeTemp = join(tmpdir(), `claude-${process.getuid?.()}`);
  await mkdir(claudeTemp, { recursive: true });
  directory = await mkdtemp(join(claudeTemp, 'background-task-entry-'));
  vi.stubEnv('HOME', directory);
  const transcripts = join(directory, '.claude', 'projects', 'fixture', 'session', 'subagents');
  const tasks = join(directory, 'tasks');
  await Promise.all([mkdir(transcripts, { recursive: true }), mkdir(tasks)]);
  bashFile = join(tasks, `${bashId}.output`);
  const agentFile = join(tasks, `${taskId}.output`);
  const transcript = join(transcripts, `agent-${taskId}.jsonl`);
  const transcriptLines = Array.from({ length: 11 }, (_, index) => [
    {
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: `toolu_read_${index}`,
            name: 'Read',
            input: { file_path: `step-${index}.txt` },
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
            tool_use_id: `toolu_read_${index}`,
            content: `Read result ${index}`,
          },
        ],
      },
    },
  ])
    .flat()
    .map((entry) => JSON.stringify(entry));
  await Promise.all([
    writeFile(bashFile, `excluded prefix\n${'x'.repeat(64 * 1024)}\nfixture started\n`),
    writeFile(transcript, transcriptLines.join('\n') + '\n'),
    symlink(transcript, agentFile),
  ]);

  const history = applyNotificationOnHistory(
    [],
    [
      ...launch(
        'Bash',
        'printf fixture',
        { command: 'printf fixture', run_in_background: true },
        `Command running in background with ID: ${bashId}. Output is being written to: ${bashFile}`
      ),
      ...launch(
        'Agent',
        'Fixture agent',
        { description: 'Fixture agent', prompt: 'Inspect files', run_in_background: true },
        `Async agent launched successfully.\nagentId: ${agentId} (internal ID)\nOutput is being written to: ${agentFile}`
      ),
    ],
    undefined,
    { targetAssistantEntryId: 'fixture-assistant' }
  ).map((entry) => ({
    ...entry,
    finished: true,
  }));

  pendingOutput = undefined;
  prompts = [];
  const sessionStore = {
    sessionId: session.id,
    roomId,
    doc: new LoroDoc(),
    firstSynced: Promise.resolve(),
    acquireSync: () => () => {},
    getSyncState: () => 'synced',
    subscribeSyncState: () => () => {},
    getState: () => ({ session, history, mq: [] }),
    subscribe: () => () => {},
  } satisfies Partial<SessionDocStore>;

  const requestBackgroundTaskControl: WorkspaceRuntime['requestBackgroundTaskControl'] = async (
    machineId,
    input
  ) => {
    const request = BackgroundTaskControlRequestSchema.parse(input);
    if (machineId !== session.machineId || request.sessionId !== session.id) {
      throw new Error('Background request routed to the wrong machine or session');
    }
    if (request.action === 'capabilities') return { ok: true, canStop: true, canSend: true };
    const source = resolveBackgroundTaskSourceFromHistory(history, request.taskId);
    if (!source) return { ok: false, error: 'Task has no persisted source' };
    if (request.action === 'output') {
      const response = readBackgroundTaskOutput(source.outputFile, request.cursor)
        .then((output) => ({ ok: true as const, output }))
        .catch((error: unknown) => ({ ok: false as const, error: String(error) }));
      pendingOutput = response;
      return response;
    }
    const target = request.action === 'stop' ? source.taskId : source.agentId;
    if (!target) return { ok: false, error: 'Task has no ACP recipient' };
    prompts.push(
      buildBackgroundTaskGuidance(
        request.action,
        target,
        request.action === 'send' ? request.text : undefined
      )
    );
    return { ok: true, requested: true };
  };

  // The process boundary supplies one synced session and receives its machine RPCs.
  // The app's router, metadata lookup, history applier, and UI all run unchanged.
  const runtime = {
    workspaceId: 'fixture-workspace' as WorkspaceId,
    workspaceSlug: 'local',
    acquireSessionStore: async () => sessionStore as SessionDocStore,
    releaseSessionStoreRef: () => {},
    publishSessionViewing: () => {},
    requestBackgroundTaskControl,
  } satisfies Partial<WorkspaceRuntime>;
  const store = createStore();
  store.set(runtimeAtom, runtime as WorkspaceRuntime);
  store.set(setWorkspaceContextAtom, { slug: runtime.workspaceSlug, workspaceId: runtime.workspaceId });
  store.set(runtimeInitializingAtom, false);
  store.set(userAtom, { id: session.userId, name: 'Fixture owner', email: 'fixture-owner@example.invalid' });
  store.set(sessionMetaCacheAtom, { [roomId]: session });
  store.set(docMetaCacheReadyAtom, true);
  const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <Provider store={store}>
        <PlatformContext.Provider value={platform}>
          <LocalPlatformAuthProvider authClient={authClient}>
            <I18nextProvider i18n={i18n}>
              <RouterContextProvider router={router}>
                <ForceMobileLayoutProvider force>
                  <SessionDetail sessionId={session.id} />
                </ForceMobileLayoutProvider>
              </RouterContextProvider>
            </I18nextProvider>
          </LocalPlatformAuthProvider>
        </PlatformContext.Provider>
      </Provider>
    );
  });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (directory) await rm(directory, { recursive: true, force: true });
});

function button(label: string, scope: ParentNode = document): HTMLButtonElement {
  const found = [...scope.querySelectorAll('button')].find(
    (element) =>
      element.getAttribute('aria-label') === label || element.textContent?.trim() === label
  );
  if (!found) throw new Error(`Missing button "${label}": ${scope.textContent?.slice(0, 350)}`);
  return found;
}

async function click(element: HTMLElement) {
  await act(async () => element.click());
}

async function openTask(label: string) {
  await click(button('会话标签页'));
  await click(button('后台任务'));
  const panel = document.querySelector('[data-testid="background-tasks-panel"]');
  if (!panel) throw new Error('The session page did not open the background tasks panel');
  const row = [...panel.querySelectorAll('button')].find((item) =>
    item.textContent?.includes(label)
  );
  if (!row) throw new Error(`The session task list did not include "${label}"`);
  await click(row);
  await act(async () => {
    await pendingOutput;
  });
  const detail = document.querySelector('[data-testid="background-task-detail"]');
  if (!detail) throw new Error(`The session page did not open "${label}" details`);
  return detail;
}

it('follows Claude Bash output from the session page', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const detail = await openTask('printf fixture');
  const output = () => detail.querySelector('[data-task-output]')?.textContent;
  expect(output(), 'Bash output should come from the daemon file').toContain('fixture started');
  expect(output()).not.toContain('excluded prefix');
  await appendFile(bashFile, 'fixture advanced\n');
  await act(() => vi.advanceTimersByTimeAsync(1999));
  expect(output()).not.toContain('fixture advanced');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
    await pendingOutput;
  });
  expect(output()).toContain('fixture advanced');
}, 20_000);

it('shows the latest ten Claude subagent steps from the session page', async () => {
  const detail = await openTask('Fixture agent');
  expect(detail.textContent).toContain('最近 10 步');
  const steps = [...detail.querySelectorAll('[data-task-output] li')];
  expect(steps).toHaveLength(10);
  steps.forEach((step, index) => {
    expect(step.textContent).toContain('Read');
    expect(step.textContent).toContain(`step-${index + 1}.txt`);
    expect(step.textContent).toContain(`Read result ${index + 1}`);
  });
}, 20_000);

it('requests stopping the running Bash task from the session page', async () => {
  const detail = await openTask('printf fixture');
  const stop = button('停止', detail);
  expect(stop.disabled).toBe(false);
  await click(stop);
  await click(button('确认停止'));
  expect(detail.textContent).toContain('已请求停止');
  expect(prompts).toEqual(['Call TaskStop with these arguments: {"task_id":"b123abc"}']);
}, 20_000);

it('sends the running subagent a verbatim message from the session page', async () => {
  const detail = await openTask('Fixture agent');
  const input = detail.querySelector('textarea');
  if (!input) throw new Error('Missing subagent message field');
  expect(input.disabled).toBe(false);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
      input,
      message
    );
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click(button('发送', detail));
  expect(detail.textContent).toContain('已请求发送消息');
  expect(prompts).toEqual([
    'Call SendMessage with these arguments. Deliver the message verbatim: ' +
      JSON.stringify({ to: agentId, message }),
  ]);
}, 20_000);
