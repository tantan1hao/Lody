// @vitest-environment jsdom

import { act, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  ACP_CAPABILITY_CACHE_VERSION,
  buildPendingUserHistoryEntry,
  getMachineFlockDocId,
  machineFlockKeys,
  writeMachineFlockRowToFlock,
  type AgentConfigId,
  type MachineId,
  type WorkspaceId,
  getSessionRoomId,
  sessionDocSchema,
  type MessageQueueItem,
  type SessionId,
} from '@lody/shared';
import { Mirror } from 'loro-mirror';
import { LoroRepo } from 'loro-repo';
import type { SessionDocStore } from '../src/atoms/runtime';
import {
  buildEditedMessageQueueItem,
  MessageQueueDisplay,
  refreshQueueSteerCapability,
  shouldRequestNativeQueueSteer,
} from '../src/components/sessions/message-queue';
import {
  guideQueueAnnouncement,
  resolveGuideTargetTurnId,
  resolveSessionMessageSubmitRoute,
} from '../src/components/sessions/session-message-submit-route';
import { initI18n } from '../src/i18n';
import { createDirectWorkspaceWriter } from '../src/providers/workspace-writer-impl';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const sessionId = 'session-test' as SessionId;
const activeGuide = {
  forceDirect: false,
  forceQueue: false,
  isPromptBusy: true,
  hasUnfinishedAssistantTurn: true,
  queuedMessageBehavior: 'guide',
} as const;
const activeHarnessCanSteer = shouldRequestNativeQueueSteer('authoritative', {
  acknowledgedSteer: true,
});

let view: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let disposeQueue: (() => Promise<void>) | undefined;

beforeEach(async () => {
  await initI18n('en');
  view = document.createElement('div');
  document.body.appendChild(view);
  root = createRoot(view);
});

afterEach(async () => {
  await act(async () => root.unmount());
  view.remove();
  await disposeQueue?.();
  disposeQueue = undefined;
});

it('routes a supported busy composer submission to Guide and explains an unsupported queue', () => {
  expect(
    resolveSessionMessageSubmitRoute({ ...activeGuide, canSteer: activeHarnessCanSteer })
  ).toEqual({
    type: 'guide',
  });
  const unsupported = resolveSessionMessageSubmitRoute({
    ...activeGuide,
    canSteer: shouldRequestNativeQueueSteer('authoritative', { acknowledgedSteer: false }),
  });
  expect(unsupported.type).toBe('queue');
  expect(guideQueueAnnouncement(unsupported, 'guide')).toBe('该会话不支持引导，已排队');
});

it('guides a remote-owned turn using the synchronized owner capability before the renderer rerenders', async () => {
  const repo = await LoroRepo.create({});
  const ownerRepo = await LoroRepo.create({});
  disposeQueue = async () => {
    await Promise.all([repo.destroy(), ownerRepo.destroy()]);
  };
  const workspaceId = 'workspace-test' as WorkspaceId;
  const rendererMachineId = 'renderer-machine' as MachineId;
  const ownerMachineId = 'owner-machine' as MachineId;
  const agentConfigId = 'claude-config' as AgentConfigId;
  for (const [machineRepo, machineId, acknowledgedSteer] of [
    [repo, rendererMachineId, false],
    [ownerRepo, ownerMachineId, true],
  ] as const) {
    const { flock } = await machineRepo.openFlockDoc(getMachineFlockDocId(workspaceId, machineId));
    writeMachineFlockRowToFlock(flock, {
      key: machineFlockKeys.acpCapability(agentConfigId),
      value: {
        cliType: 'builtin',
        agentType: 'claude',
        cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
        provenance: 'runtime',
        sourceVersion: 'test-adapter',
        modes: [],
        models: [],
        sessionFork: false,
        acknowledgedSteer,
        fetchedAt: 1,
      },
    });
  }

  const runtime = { repo, workspaceId };
  expect(await refreshQueueSteerCapability(runtime, rendererMachineId, agentConfigId)).toBe(false);
  expect(await refreshQueueSteerCapability(runtime, ownerMachineId, agentConfigId)).toBeUndefined();

  const docId = getMachineFlockDocId(workspaceId, ownerMachineId);
  const ownerDoc = await ownerRepo.openFlockDoc(docId);
  const replicaDoc = await repo.openFlockDoc(docId);
  replicaDoc.flock.importJson(ownerDoc.flock.exportJson());

  const route = resolveSessionMessageSubmitRoute({
    ...activeGuide,
    canSteer: await refreshQueueSteerCapability(runtime, ownerMachineId, agentConfigId),
  });

  expect(route).toEqual({ type: 'guide' });
});

it('can address a live owner turn while its assistant history is still gated', () => {
  const history = [{ id: 'assistant:previous', role: 'assistant', finished: true }] as const;
  const ownerMachineId = 'owner-machine' as MachineId;
  const input = {
    history,
    ownerMachineId,
    runningMachineId: ownerMachineId,
    processingUserMsgId: 'current',
    activeAssistantTurnId: undefined,
  };
  const targetTurnId = resolveGuideTargetTurnId(input);
  const route = resolveSessionMessageSubmitRoute({
    ...activeGuide,
    canSteer: activeHarnessCanSteer,
    hasUnfinishedAssistantTurn: targetTurnId != null,
  });

  expect(route).toEqual({ type: 'guide' });
  expect(targetTurnId).toBe('assistant:current');
  expect(
    resolveGuideTargetTurnId({ ...input, runningMachineId: 'renderer-machine' as MachineId })
  ).toBeUndefined();
  expect(
    resolveGuideTargetTurnId({
      ...input,
      history: [{ id: 'assistant:current', role: 'assistant' }],
    })
  ).toBeUndefined();
});

async function renderQueue() {
  const repo = await LoroRepo.create({});
  const { doc } = await repo.openPersistedDoc(getSessionRoomId(sessionId));
  const mirror = new Mirror({
    doc,
    schema: sessionDocSchema,
    initialState: { session: { id: sessionId }, history: [] },
  });
  disposeQueue = async () => {
    mirror.dispose();
    await repo.destroy();
  };

  const sessionStore = {
    setState: (updater: Parameters<SessionDocStore['setState']>[0]) =>
      mirror.setState(updater as never),
  } as SessionDocStore;
  const writer = createDirectWorkspaceWriter({
    repo,
    acquireSessionStore: async () => sessionStore,
    releaseSessionStoreRef: () => undefined,
    acquirePreviewVisualCommentStore: async () => {
      throw new Error('Expected a session queue write');
    },
    releasePreviewVisualCommentStoreRef: () => undefined,
  });
  for (const [index, task] of ['First prompt', 'Second prompt'].entries()) {
    await writer.enqueueSessionMessage(sessionId, {
      task,
      userTurnId: `turn-${index}`,
      userId: 'user',
      timestamp: '2026-01-01T00:00:00.000Z',
      acpSessionConfig: { prompt: task, cliType: 'builtin', agentType: 'claude' },
    });
  }

  const getState = () => mirror.getState();
  const subscribe = (listener: () => void) => mirror.subscribe(listener);
  const markEditing = (item: MessageQueueItem, editing: boolean) =>
    writer.updateSessionMessage(sessionId, item.$cid, {
      isEditing: editing,
      editingStartedAt: editing ? 1 : undefined,
    });
  async function steer(item: MessageQueueItem) {
    const entry = buildPendingUserHistoryEntry({
      userId: item.userId,
      inputBlocks: [{ type: 'text', text: item.task }],
      timestamp: item.timestamp,
      inputConfig: item.acpSessionConfig,
      status: 'pending_apply',
    });
    if (!entry || !item.userTurnId) throw new Error('Expected a valid queued prompt');
    return writer.moveSessionMessageToHistory(sessionId, item.$cid, {
      ...entry,
      id: item.userTurnId,
    });
  }

  function Queue() {
    const state = useSyncExternalStore(subscribe, getState);
    return (
      <MessageQueueDisplay
        sessionId={sessionId}
        items={(state.mq ?? []) as MessageQueueItem[]}
        onReorder={(active, over) => writer.reorderSessionMessages(sessionId, [active, over])}
        onRemove={(id) => writer.removeSessionMessage(sessionId, id)}
        onEditStart={(item) => markEditing(item, true)}
        onEditCancel={(item) => markEditing(item, false)}
        onEditSave={(item, text) =>
          writer.updateSessionMessage(
            sessionId,
            item.$cid,
            buildEditedMessageQueueItem(item, text, '[Image message]')
          )
        }
        onSteer={async (item) => {
          await steer(item);
        }}
        showSteerAction
        nativeSteer={activeHarnessCanSteer}
      />
    );
  }

  await act(async () => root.render(<Queue />));
  return { getState, steer };
}

function buttons(label: string) {
  return [...view.querySelectorAll<HTMLButtonElement>(`button[aria-label="${label}"]`)];
}

it('offers immediate steering on the selected queued item even when it is not the head', async () => {
  const { getState, steer } = await renderQueue();
  const item = getState().mq![1] as MessageQueueItem;
  const steerButtons = buttons('Send now (Steer)');
  expect(steerButtons).toHaveLength(2);
  await act(async () => steerButtons[1]!.click());
  expect(getState().mq?.map((row) => row.task)).toEqual(['First prompt']);
  expect(getState().history).toMatchObject([
    { id: 'turn-1', status: 'pending_apply', inputConfig: { prompt: 'Second prompt' } },
  ]);
  expect(await steer(item)).toBe(false);
  expect(getState().history).toHaveLength(1);
});

it('edits and saves the queue head offline, then discards edits with Escape and the cancel button', async () => {
  const { getState } = await renderQueue();

  async function edit(text: string) {
    await act(async () => buttons('Edit queued message')[0]!.click());
    const textarea = view.querySelector('textarea')!;
    expect(textarea.disabled).toBe(false);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        textarea,
        text
      );
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(textarea.value).toBe(text);
    return textarea;
  }

  await edit('Edited prompt');
  await act(async () => buttons('Save changes (Enter)')[0]!.click());
  expect(getState().mq?.[0]).toMatchObject({
    task: 'Edited prompt',
    isEditing: false,
    acpSessionConfig: { prompt: 'Edited prompt' },
  });

  const textarea = await edit('Discard this draft');
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  expect(view.querySelector('textarea')).toBeNull();
  expect(getState().mq?.[0]).toMatchObject({ task: 'Edited prompt', isEditing: false });

  await edit('Discard with the cancel button');
  const cancel = buttons('Cancel edit (Esc)')[0]!;
  await act(async () => cancel.focus());
  expect(view.querySelector('textarea')).not.toBeNull();
  await act(async () => cancel.click());
  expect(view.querySelector('textarea')).toBeNull();
  expect(getState().mq?.[0]).toMatchObject({ task: 'Edited prompt', isEditing: false });
});
