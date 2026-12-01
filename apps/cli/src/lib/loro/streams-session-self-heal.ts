import type { LoroRepo } from 'loro-repo';

/**
 * Self-heal for the streams-crdt 0.15.1 "frozen local append" wedge.
 *
 * `StreamsCrdt.getOrCreateFrozenLocalAppend` refuses a new append while a
 * frozen append of the other source is still parked:
 *   `${existing.source} local append must be finalized before ${source} append`
 * A network failure mid-append leaves `frozenLocalAppend` set. Only
 * `finalizeDirectLocalAppendIfNeeded` clears it, and only for "direct"
 * appends, so a parked "pending" append makes every later sync/join throw the
 * same internal_error forever. loro-repo then sanitizes that fault, and many
 * unrelated faults, to `Streams sync failed: internal_error` or
 * `Streams join failed: internal_error`. Rejoining reuses the same
 * `StreamsCrdt` (the room session outlives our subscription), so nothing
 * short of a process restart cleared a real wedge. The sanitized string is
 * not that wedge: only the sentence above identifies it.
 *
 * The heal destroys the room's StreamsCrdt session and lets the repo build a
 * fresh one over the SAME replica. The persisted remote cursor and the CRDT
 * replica are both kept. The fresh session's initial join re-exports every
 * local op newer than the cursor's server-acknowledged version, so nothing
 * parked in the old session's in-memory queue is lost.
 */

export const FROZEN_APPEND_SELF_HEAL_LOG_TAG = '[selfheal-frozen-append]';

const FROZEN_APPEND_MESSAGE = 'local append must be finalized before';

function collectErrorMessages(error: unknown, depth = 0): string[] {
  if (depth > 4 || error === null || error === undefined) {
    return [];
  }
  if (typeof error === 'string') {
    return [error];
  }
  if (typeof error !== 'object') {
    return [];
  }
  const messages: string[] = [];
  const record = error as { message?: unknown; cause?: unknown; report?: unknown };
  if (typeof record.message === 'string') {
    messages.push(record.message);
  }
  messages.push(...collectErrorMessages(record.cause, depth + 1));
  const report = record.report as
    | { transports?: ReadonlyArray<{ failures?: ReadonlyArray<{ error?: unknown }> }> }
    | undefined;
  for (const transport of report?.transports ?? []) {
    for (const failure of transport.failures ?? []) {
      messages.push(...collectErrorMessages(failure.error, depth + 1));
    }
  }
  return messages;
}

/**
 * True only when some error in the chain still carries the frozen-append
 * sentence. A sanitized internal_error without that sentence is a different
 * fault and must not rebuild the session.
 */
export function isFrozenLocalAppendSyncError(error: unknown): boolean {
  return collectErrorMessages(error).some((message) => message.includes(FROZEN_APPEND_MESSAGE));
}

/** Same check for a `RepoSyncReport` that resolved with failures. */
export function reportHasFrozenLocalAppendFailure(report: unknown): boolean {
  return isFrozenLocalAppendSyncError({ report });
}

type StreamsRoomRestartAdapter = {
  restartRoomSessions(
    rooms: ReadonlyArray<{ kind: 'flock'; flockDocId: string } | { kind: 'doc'; docId: string }>
  ): Promise<void>;
};

type RepoRoomDetacher = {
  detachRoomsForResource(kind: 'flock-doc' | 'doc', id: string): Promise<() => Promise<void>>;
};

export class StreamsSessionRebuildUnsupportedError extends Error {
  constructor(detail: string) {
    super(`Streams room session rebuild is unavailable: ${detail}`);
    this.name = 'StreamsSessionRebuildUnsupportedError';
  }
}

/**
 * Destroys and rebuilds the Streams room session (one `StreamsCrdt`) for a
 * Flock doc without touching its replica or persisted cursor.
 *
 * Mirrors what `LoroRepo.unloadFlockDoc` does around eviction, minus the
 * eviction: detach every live room binding for the resource (session refCount
 * drops to 0), tear the idle session down via the adapter's documented
 * `restartRoomSessions`, then rebind. Keeping the replica matters — other
 * holders keep `handle.flock` references, and an eviction would orphan their
 * later writes.
 *
 * `syncRunner.detachRoomsForResource` is loro-repo 0.20 internal; it is
 * feature-checked and the call fails with
 * `StreamsSessionRebuildUnsupportedError` instead of guessing.
 * `restartRoomSessions` rejects while a one-shot sync or join acquisition is
 * still in flight. The diagnostic channel fires from inside the failing room
 * write/sync itself, so those operations are often still settling when the heal
 * reaches this point; a short bounded retry lets them drain instead of failing
 * the whole heal on the race.
 */
export const ACTIVE_ROOM_RESTART_ERROR_TEXT = 'Cannot restart an active Streams room session';

/**
 * Bounded drain window before giving the rebuild back to the heal backoff.
 * The refusals are caused by in-flight one-shot syncs of the same doc, and
 * those can run up to their caller's full timeout (the Machine Flock sync
 * wrapper uses 8s) before the underlying operation settles, so the window
 * must span several of those deadlines rather than a few ticks.
 */
const ACTIVE_ROOM_RESTART_RETRY_DELAYS_MS = [100, 200, 400, 800, 1600, 3200, 6400] as const;

async function restartRoomSessionsWithDrain(
  restartRoomSessions: (
    rooms: ReadonlyArray<{ kind: 'flock'; flockDocId: string }>
  ) => Promise<void>,
  flockDocId: string
): Promise<void> {
  const delays: readonly number[] = ACTIVE_ROOM_RESTART_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await restartRoomSessions([{ kind: 'flock', flockDocId }]);
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (attempt >= delays.length || !message.includes(ACTIVE_ROOM_RESTART_ERROR_TEXT)) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

export async function rebuildFlockDocStreamsSession(
  repo: LoroRepo,
  flockDocId: string,
  transportId = 'streams'
): Promise<void> {
  const adapter = repo.getTransportAdapter(transportId) as
    | Partial<StreamsRoomRestartAdapter>
    | undefined;
  if (!adapter) {
    throw new StreamsSessionRebuildUnsupportedError(`no '${transportId}' transport attached`);
  }
  if (typeof adapter.restartRoomSessions !== 'function') {
    throw new StreamsSessionRebuildUnsupportedError('adapter has no restartRoomSessions');
  }
  const syncRunner = (repo as unknown as { syncRunner?: Partial<RepoRoomDetacher> }).syncRunner;
  if (!syncRunner || typeof syncRunner.detachRoomsForResource !== 'function') {
    throw new StreamsSessionRebuildUnsupportedError('repo has no detachRoomsForResource');
  }

  const rebind = await syncRunner.detachRoomsForResource.call(syncRunner, 'flock-doc', flockDocId);
  try {
    const restartRoomSessions = adapter.restartRoomSessions.bind(adapter);
    await restartRoomSessionsWithDrain(restartRoomSessions, flockDocId);
  } finally {
    await rebind();
  }
}
