// @vitest-environment jsdom

import { act } from 'react';
import { createStore, Provider } from 'jotai';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import {
  CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
  getMachineRoomId,
  getSessionRoomId,
  type MachineId,
  type SessionHistoryParsed,
  type SessionId,
} from '@lody/shared';

import { machineMetaCacheAtom, sessionMetaCacheAtom } from '../src/atoms/doc-meta';
import { rpcAcceptedTurnsAtom } from '../src/atoms/session-dispatch-delivery';
import { MessageRowView } from '../src/components/ai-gui/view';
import { initI18n } from '../src/i18n';

it('restores a failed bubble with its resend action and hides the failure after delivery', async () => {
  await initI18n('en');
  const sessionId = 'session-send-failure' as SessionId;
  const message = {
    id: 'original-turn',
    role: 'user',
    userId: 'test-user',
    items: [{ type: 'text', text: 'Original text' }],
    status: 'pending',
    timestamp: '2026-12-05T08:00:00.000Z',
    read: false,
  } satisfies SessionHistoryParsed;
  const storageKey = 'lody-session-send-failures';
  localStorage.setItem(storageKey, JSON.stringify({ [`${sessionId}:${message.id}`]: 'offline' }));
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <Provider>
          <MessageRowView sessionId={sessionId} message={message} />
        </Provider>
      );
    });
    expect(container.textContent).toContain('Original text');
    expect(container.textContent).toContain('Not sent');
    expect(container.textContent).toContain('Connection unavailable.');
    expect(
      [...container.querySelectorAll('button')].some((button) => button.textContent === 'Retry')
    ).toBe(true);

    await act(async () => {
      root.render(
        <Provider>
          <MessageRowView
            sessionId={sessionId}
            message={{ ...message, status: 'processing', read: true }}
          />
        </Provider>
      );
    });
    expect(container.querySelectorAll('[data-session-turn-id="original-turn"]')).toHaveLength(1);
    expect(container.textContent).not.toContain('Not sent');
  } finally {
    await act(async () => root.unmount());
    localStorage.removeItem(storageKey);
  }
});

it('shows the executor-accepted state until the entry status confirms handoff', async () => {
  await initI18n('en');
  const sessionId = 'session-accepted-pending' as SessionId;
  const message = {
    id: 'accepted-turn',
    role: 'user',
    userId: 'test-user',
    items: [{ type: 'text', text: 'Accepted text' }],
    status: 'pending',
    timestamp: '2026-12-07T08:00:00.000Z',
    read: false,
  } satisfies SessionHistoryParsed;
  const store = createStore();
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => {
      store.set(rpcAcceptedTurnsAtom, new Set([`${sessionId}:${message.id}`]));
    });
    await act(async () => {
      root.render(
        <Provider store={store}>
          <MessageRowView sessionId={sessionId} message={message} />
        </Provider>
      );
    });
    // The dispatch-turn ACK means "the executor stashed the turn": an honest
    // intermediate state — not the delivered checkmark, not a failure.
    expect(container.textContent).toContain('Accepted text');
    expect(container.textContent).toContain('Accepted by the executor, handing it to the agent.');
    expect(container.textContent).not.toContain('Not sent');
    expect(container.querySelector('[title="Delivered"]')).toBeNull();

    // The machine's doc layer auto-marks the latest user entry 'seen' the
    // moment it syncs — that read receipt precedes the prompt handoff and must
    // keep the honest intermediate state, not the delivered checkmark.
    await act(async () => {
      root.render(
        <Provider store={store}>
          <MessageRowView
            sessionId={sessionId}
            message={{ ...message, status: 'seen', read: true }}
          />
        </Provider>
      );
    });
    expect(container.textContent).toContain('Accepted by the executor, handing it to the agent.');
    expect(container.querySelector('[title="Delivered"]')).toBeNull();

    await act(async () => {
      root.render(
        <Provider store={store}>
          <MessageRowView
            sessionId={sessionId}
            message={{ ...message, status: 'processing', read: true }}
          />
        </Provider>
      );
    });
    expect(container.textContent).not.toContain('Accepted by the executor');
    expect(container.querySelector('[title="Delivered"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});

it('keeps a failed turn retryable only when the executor proves it never reached ACP', async () => {
  await initI18n('en');
  const sessionId = 'terminal-send-state' as SessionId;
  const message: SessionHistoryParsed = {
    id: 'handoff-turn',
    role: 'user',
    items: [{ type: 'text', text: 'Check handoff' }],
    status: 'failed',
    timestamp: '2026-12-07T08:00:00.000Z',
    read: true,
  };
  const store = createStore();
  store.set(rpcAcceptedTurnsAtom, new Set([`${sessionId}:${message.id}`]));
  const container = document.createElement('div');
  const root = createRoot(container);
  async function render(delivery: SessionHistoryParsed['promptDelivery']) {
    await act(async () => {
      root.render(
        <Provider store={store}>
          <MessageRowView
            sessionId={sessionId}
            message={{
              ...message,
              promptDelivery: delivery,
              promptDeliveryRetryToken: delivery === 'not-sent' ? 'test-retry-token' : undefined,
            }}
          />
        </Provider>
      );
    });
  }
  try {
    await render('not-sent');
    expect(container.textContent).toContain('Not sent');
    expect(container.textContent).toContain('Retry');
    expect(container.querySelector('[title="Delivered"]')).toBeNull();

    await render('sent');
    expect(container.textContent).not.toContain('Retry');
    expect(container.querySelector('[title="Delivered"]')).not.toBeNull();

    await render('unconfirmed');
    expect(container.textContent).toContain('could not confirm');
    expect(container.textContent).not.toContain('Retry');
    expect(container.querySelector('[title="Delivered"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});

it('restores terminal delivery from history even when a stale timeout is present', async () => {
  await initI18n('en');
  const sessionId = 'legacy-terminal-reloaded' as SessionId;
  const message = {
    id: 'legacy-terminal-turn',
    role: 'user',
    items: [{ type: 'text', text: 'Legacy terminal history' }],
    timestamp: '2026-12-07T08:00:00.000Z',
    read: true,
  } satisfies SessionHistoryParsed;
  const storageKey = 'lody-session-send-failures';
  localStorage.setItem(storageKey, JSON.stringify({ [`${sessionId}:${message.id}`]: 'timeout' }));
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    for (const status of ['handled', 'failed', 'canceled'] as const) {
      await act(async () => {
        root.render(
          <Provider>
            <MessageRowView sessionId={sessionId} message={{ ...message, status }} />
          </Provider>
        );
      });
      expect(container.querySelector('[title="Delivered"]')).not.toBeNull();
      expect(container.textContent).not.toContain('Not sent');
      expect(container.textContent).not.toContain('Retry');
    }
  } finally {
    await act(async () => root.unmount());
    localStorage.removeItem(storageKey);
  }
});

it('uses a legacy claim or a modern agent receipt for a resend, never an ACK alone', async () => {
  await initI18n('en');
  const sessionId = 'deferred-resend' as SessionId;
  const machineId = 'resend-machine' as MachineId;
  const message: SessionHistoryParsed = {
    id: 'deferred-turn',
    role: 'user',
    items: [{ type: 'text', text: 'Deferred turn' }],
    timestamp: '2026-12-07T08:00:00.000Z',
    read: false,
    dispatchDeferred: true,
  };
  const store = createStore();
  store.set(sessionMetaCacheAtom, {
    [getSessionRoomId(sessionId)]: {
      id: sessionId, machineId, userId: 'fixture-owner', createdAt: message.timestamp,
      cliType: 'builtin', agentType: 'codex',
    },
  });
  store.set(rpcAcceptedTurnsAtom, new Set([`${sessionId}:${message.id}`]));
  const container = document.createElement('div');
  const root = createRoot(container);
  const render = async (
    receiptCapable: boolean,
    status: SessionHistoryParsed['status'],
    promptDelivery?: SessionHistoryParsed['promptDelivery']
  ) => {
    await act(async () => {
      store.set(machineMetaCacheAtom, {
        [getMachineRoomId(machineId)]: {
          id: machineId, name: 'Resend machine', cliVersion: '0.0.0', os: 'darwin',
          sessions: [sessionId],
          protocolCapabilities: receiptCapable ? CURRENT_MACHINE_PROTOCOL_CAPABILITIES : {},
        },
      });
      root.render(
        <Provider store={store}>
          <MessageRowView sessionId={sessionId} message={{ ...message, status, promptDelivery }} />
        </Provider>
      );
    });
    return container.querySelector('[title="Delivered"]');
  };
  try {
    expect(await render(false, undefined)).toBeNull();
    expect(await render(false, 'seen')).toBeNull();
    expect(await render(false, 'pending')).toBeNull();
    expect(await render(false, 'processing')).not.toBeNull();
    expect(await render(true, undefined)).toBeNull();
    expect(await render(true, 'pending')).toBeNull();
    expect(await render(true, 'processing')).not.toBeNull();
    expect(await render(true, 'handled')).not.toBeNull();
    expect(await render(true, 'failed')).not.toBeNull();
    expect(await render(true, 'canceled')).not.toBeNull();
    expect(await render(true, 'processing', 'sent')).not.toBeNull();
    expect(await render(true, 'processing', 'not-sent')).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});

it('keeps a legacy execution claim delivered when machine info is null', async () => {
  await initI18n('en');
  const sessionId = 'deferred-resend-null-machine' as SessionId;
  const machineId = 'missing-machine' as MachineId;
  const message: SessionHistoryParsed = {
    id: 'deferred-turn',
    role: 'user',
    items: [{ type: 'text', text: 'Deferred turn' }],
    timestamp: '2026-12-07T08:00:00.000Z',
    read: true,
    dispatchDeferred: true,
  };
  const store = createStore();
  store.set(sessionMetaCacheAtom, {
    [getSessionRoomId(sessionId)]: {
      id: sessionId, machineId, userId: 'fixture-owner', createdAt: message.timestamp,
      cliType: 'builtin', agentType: 'codex',
    },
  });
  store.set(rpcAcceptedTurnsAtom, new Set([`${sessionId}:${message.id}`]));
  const container = document.createElement('div');
  const root = createRoot(container);
  const render = async (status: SessionHistoryParsed['status']) => {
    await act(async () => {
      root.render(
        <Provider store={store}>
          <MessageRowView sessionId={sessionId} message={{ ...message, status }} />
        </Provider>
      );
    });
  };
  try {
    for (const status of ['processing', 'handled', 'failed', 'canceled'] as const) {
      await render(status);
      expect(container.querySelector('[title="Delivered"]')).not.toBeNull();
      expect(container.querySelector('[title="Sending"]')).toBeNull();
      expect(container.textContent).not.toContain('Not sent');
      expect(container.textContent).not.toContain('Retry');
    }
    await render(undefined);
    expect(container.querySelector('[title="Delivered"]')).toBeNull();
    expect(container.textContent).toContain('Accepted by the executor, handing it to the agent.');
  } finally {
    await act(async () => root.unmount());
  }
});
