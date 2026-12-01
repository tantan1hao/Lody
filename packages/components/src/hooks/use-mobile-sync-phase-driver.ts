import { useEffect, useRef, useState } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { lodyConnectionUiStateAtom } from '@/atoms/control-connection';
import {
  mobileActiveSessionSyncStateAtom,
  mobileSyncPhaseAtom,
} from '@/atoms/mobile-sync-indicator';
import {
  MOBILE_SYNC_FRESH_MS,
  isMobileSyncCaughtUp,
  mobileSyncFreshDelayMs,
} from '@/lib/mobile-sync-indicator';

/**
 * Drives `mobileSyncPhaseAtom`. Starts in 「同步中」 on mount and again each
 * time the page returns to the foreground (Safari tab switch / app resume /
 * bfcache restore), then settles to 「已是最新」 once caught up, then hides.
 */
export function useMobileSyncPhaseDriver(enabled: boolean): void {
  const connection = useAtomValue(lodyConnectionUiStateAtom);
  const sessionSyncState = useAtomValue(mobileActiveSessionSyncStateAtom);
  const [phase, setPhase] = useAtom(mobileSyncPhaseAtom);
  const [resumeEpoch, setResumeEpoch] = useState(0);
  const syncingStartedAtRef = useRef(Date.now());
  const caughtUp = isMobileSyncCaughtUp(connection, sessionSyncState);

  useEffect(() => {
    if (!enabled) {
      setPhase('idle');
      return;
    }
    syncingStartedAtRef.current = Date.now();
    setPhase('syncing');
    const onResume = () => {
      if (document.visibilityState !== 'visible') return;
      syncingStartedAtRef.current = Date.now();
      setPhase('syncing');
      setResumeEpoch((value) => value + 1);
    };
    document.addEventListener('visibilitychange', onResume);
    window.addEventListener('pageshow', onResume);
    return () => {
      document.removeEventListener('visibilitychange', onResume);
      window.removeEventListener('pageshow', onResume);
    };
  }, [enabled, setPhase]);

  useEffect(() => {
    if (!enabled) return;
    if (!caughtUp) {
      // Offline / reconnecting are already spelled out by the connection pill.
      if (connection === 'online') {
        syncingStartedAtRef.current = Date.now();
        setPhase('syncing');
      }
      return;
    }
    if (phase !== 'syncing') return;
    const timer = window.setTimeout(
      () => setPhase((current) => (current === 'syncing' ? 'fresh' : current)),
      mobileSyncFreshDelayMs(syncingStartedAtRef.current, Date.now())
    );
    return () => window.clearTimeout(timer);
  }, [enabled, caughtUp, connection, phase, resumeEpoch, setPhase]);

  useEffect(() => {
    if (phase !== 'fresh') return;
    const timer = window.setTimeout(
      () => setPhase((current) => (current === 'fresh' ? 'idle' : current)),
      MOBILE_SYNC_FRESH_MS
    );
    return () => window.clearTimeout(timer);
  }, [phase, setPhase]);
}
