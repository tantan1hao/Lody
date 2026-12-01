import { atom } from 'jotai';
import type { MobileSyncPhase } from '@/lib/mobile-sync-indicator';
import type { RoomSyncState } from '@/lib/room-sync-state';

/** Sync state of the session open in the mobile stack; null when none is open. */
export const mobileActiveSessionSyncStateAtom = atom<RoomSyncState | null>(null);

/** Single driver lives in `MobileWorkspaceLayout`; pills only read it. */
export const mobileSyncPhaseAtom = atom<MobileSyncPhase>('idle');
