// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { RepoTransportError } from 'loro-repo';
import { expect, it, vi } from 'vitest';
import { SessionSyncRecovery } from '../src/components/sessions/session-sync-recovery';
import { createRoomSyncTracker } from '../src/providers/room-sync-tracker';

it('renders the last upstream error and its details after sync recovers', async () => {
  const i18n = i18next.createInstance();
  await i18n.init({ lng: 'en', resources: { en: { translation: {} } } });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const tracker = createRoomSyncTracker('session-recovery');
  const upstream = new RepoTransportError('Upstream unavailable', {
    code: 'internal',
    phase: 'join',
    cause: { code: 'internal_error', message: 'Gateway returned HTTP 502' },
  });
  let unsubscribe: (() => void) | undefined;
  try {
    act(() => {
      unsubscribe = tracker.subscribeSyncState(() => {
        root.render(
          createElement(
            I18nextProvider,
            { i18n },
            createElement(SessionSyncRecovery, { recovery: tracker.getSyncRecovery() })
          )
        );
      });
    });
    act(() => tracker.markFirstSyncFailed(upstream));
    expect(container.querySelector('summary')?.textContent).toBe('Sync failed (internal_error)');
    act(() => tracker.markFirstSyncFailed(new Error('Generic retry failure')));
    act(() => tracker.markFirstSynced());
    expect(container.querySelector('summary')?.textContent).toBe(
      'Automatically recovered (reason: internal_error)'
    );
    expect(container.querySelector('details p')?.textContent).toBe('Gateway returned HTTP 502');
    expect(Number.isNaN(Date.parse(container.querySelector('time')?.dateTime ?? ''))).toBe(false);
  } finally {
    unsubscribe?.();
    tracker.dispose();
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
