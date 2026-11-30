import { describe, expect, it } from 'vitest';
import type { SessionMeta } from '@lody/shared';
import { resolveMobileStartupSession } from '../src/lib/main-brain-session';
import {
  MOBILE_SYNC_MIN_SYNCING_MS,
  MOBILE_SYNC_SETTLE_MS,
  isMobileSyncCaughtUp,
  mobileSyncFreshDelayMs,
} from '../src/lib/mobile-sync-indicator';

const session = (over: Partial<SessionMeta>): SessionMeta =>
  ({ id: 's', title: 'x', isArchived: false, lastMessageAt: 1, ...over }) as SessionMeta;

describe('resolveMobileStartupSession', () => {
  it('opens the 主脑 session first', () => {
    const sessions = [
      session({ id: 'pin', isPinned: true, lastMessageAt: 99 }),
      session({ id: 'brain', title: '主脑', lastMessageAt: 5 }),
    ];
    expect(resolveMobileStartupSession(sessions, null)?.id).toBe('brain');
  });

  it('falls back to the most recent pinned root session', () => {
    const sessions = [
      session({ id: 'old-pin', isPinned: true, lastMessageAt: 2 }),
      session({ id: 'new-pin', isPinned: true, lastMessageAt: 9 }),
      session({ id: 'child-pin', isPinned: true, lastMessageAt: 20, parentSessionId: 'x' as never }),
      session({ id: 'archived-pin', isPinned: true, lastMessageAt: 30, isArchived: true }),
      session({ id: 'plain', lastMessageAt: 50 }),
    ];
    expect(resolveMobileStartupSession(sessions, null)?.id).toBe('new-pin');
  });

  it('stays on the list when nothing qualifies', () => {
    expect(resolveMobileStartupSession([session({ id: 'plain' })], null)).toBeNull();
  });
});

describe('mobile sync indicator', () => {
  it('is caught up only when online and the open session is synced', () => {
    expect(isMobileSyncCaughtUp('online', null)).toBe(true);
    expect(isMobileSyncCaughtUp('online', 'synced')).toBe(true);
    expect(isMobileSyncCaughtUp('online', 'syncing')).toBe(false);
    expect(isMobileSyncCaughtUp('reconnecting', 'synced')).toBe(false);
  });

  it('holds 同步中 for the minimum time, then at least the settle time', () => {
    expect(mobileSyncFreshDelayMs(1000, 1000)).toBe(MOBILE_SYNC_MIN_SYNCING_MS);
    expect(mobileSyncFreshDelayMs(0, 10_000)).toBe(MOBILE_SYNC_SETTLE_MS);
  });
});
