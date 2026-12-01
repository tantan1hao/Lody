import type { LodyConnectionUiState } from '@/atoms/control-connection';
import type { RoomSyncState } from '@/lib/room-sync-state';

/**
 * Phone top-bar sync hint shown after the page opens or Safari comes back to
 * the foreground: `syncing` reads 「同步中…」, `fresh` flashes 「已是最新」.
 */
export type MobileSyncPhase = 'idle' | 'syncing' | 'fresh';

/** Keep 「同步中」 up at least this long so a fast catch-up does not blink. */
export const MOBILE_SYNC_MIN_SYNCING_MS = 800;
/** Caught-up must hold this long before we call it 「已是最新」. */
export const MOBILE_SYNC_SETTLE_MS = 600;
/** How long 「已是最新」 stays before the pill hides. */
export const MOBILE_SYNC_FRESH_MS = 1500;

/**
 * Caught up = control connection (workspace meta) is online and, when a
 * session is open, that session's room has reached `synced`.
 */
export function isMobileSyncCaughtUp(
  connection: LodyConnectionUiState,
  activeSessionSyncState: RoomSyncState | null
): boolean {
  if (connection !== 'online') return false;
  return activeSessionSyncState === null || activeSessionSyncState === 'synced';
}

/** Delay before `syncing` may flip to `fresh`, given when syncing started. */
export function mobileSyncFreshDelayMs(syncingStartedAt: number, now: number): number {
  const remainingMin = MOBILE_SYNC_MIN_SYNCING_MS - (now - syncingStartedAt);
  return Math.max(MOBILE_SYNC_SETTLE_MS, remainingMin);
}
