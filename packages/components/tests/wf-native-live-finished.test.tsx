// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionMeta } from '@lody/shared';

import { WfNativeSessionLiveList } from '../src/components/sessions/wf-native-session-live-list';
import { useWfNativeSessionLive } from '../src/components/sessions/wf-native-session-live-view';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ROLLOUT_ENTRIES = [
  { id: 'codex:rollout:120', role: 'user', text: '把验收意见逐条改掉', toolName: null },
  { id: 'codex:rollout:480', role: 'assistant', text: '三条都改完了，测试通过', toolName: null },
];
const IMPORTED_HISTORY = JSON.stringify([
  { type: 'user', text: '把验收意见逐条改掉' },
  { type: 'assistant', text: '三条都改完了，测试通过' },
]);

function wfSession(status: string | undefined): SessionMeta {
  return {
    id: 'session-1',
    userId: 'user-1',
    machineId: 'machine-1',
    cliType: 'builtin',
    agentType: 'codex',
    acpSessionId: '11111111-2222-4333-8444-555555555555',
    status: { type: 'idle' },
    isArchived: false,
    createdAt: '2026-12-04T00:00:00.000Z',
    wf: { card: 'lody-1204-demo', harness: 'codex', status },
  } as SessionMeta;
}

function Probe(props: { session: SessionMeta; historyText: string }) {
  const entries = useWfNativeSessionLive({
    session: props.session,
    workspaceId: null,
    historyText: props.historyText,
    enabled: true,
  });
  return <WfNativeSessionLiveList entries={entries} />;
}

describe('wf native live strip on a finished card', () => {
  let root: Root | null = null;
  let mount: HTMLDivElement | null = null;

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    mount?.remove();
    mount = null;
    delete (window as unknown as { ipc?: unknown }).ipc;
  });

  /** The native file is read once with the whole rollout; later reads stay pending like a long poll. */
  function installNativeFile(cardStatus: string | null) {
    let calls = 0;
    (window as unknown as { ipc: unknown }).ipc = {
      invoke: (channel: string) => {
        if (channel !== 'sessionControl.readNativeSessionLive') return Promise.resolve(null);
        calls += 1;
        if (calls > 1) return new Promise(() => {});
        return Promise.resolve({
          ok: true,
          reset: true,
          offset: 900,
          entries: ROLLOUT_ENTRIES,
          cardStatus,
        });
      },
    };
  }

  async function renderStrip(session: SessionMeta, historyText: string) {
    mount = document.createElement('div');
    document.body.appendChild(mount);
    root = createRoot(mount);
    await act(async () => {
      root?.render(<Probe session={session} historyText={historyText} />);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    return mount.querySelector('[data-wf-native-session-live="true"]');
  }

  it('keeps the strip while the card is running', async () => {
    installNativeFile('running');
    const strip = await renderStrip(wfSession('running'), IMPORTED_HISTORY);
    expect(strip?.textContent).toContain('三条都改完了，测试通过');
  });

  it('drops the strip once the card is finished and the conversation holds the history', async () => {
    installNativeFile('review_fail');
    const strip = await renderStrip(wfSession('review_fail'), IMPORTED_HISTORY);
    expect(strip).toBeNull();
    expect(mount?.textContent ?? '').not.toContain('三条都改完了，测试通过');
  });

  it('trusts the status on disk over a stale running status in the session meta', async () => {
    installNativeFile('pass');
    const strip = await renderStrip(wfSession('running'), IMPORTED_HISTORY);
    expect(strip).toBeNull();
  });

  it('keeps the strip on a finished card whose conversation is still empty', async () => {
    installNativeFile('pass');
    const strip = await renderStrip(wfSession('pass'), '[]');
    expect(strip?.textContent).toContain('三条都改完了，测试通过');
  });
});
