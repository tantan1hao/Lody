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
 * same internal_error forever. The repo surfaces it sanitized as
 * `Streams sync failed: internal_error`. Rejoining reuses the same
 * `StreamsCrdt` (the room session outlives our subscription), so nothing
 * short of a process restart cleared it.
 *
 * The heal destroys the room's StreamsCrdt session and lets the repo build a
 * fresh one over the SAME replica. The persisted remote cursor and the CRDT
 * replica are both kept. The fresh session's initial join re-exports every
 * local op newer than the cursor's server-acknowledged version, so nothing
 * parked in the old session's in-memory queue is lost.
 */

export const FROZEN_APPEND_SELF_HEAL_LOG_TAG = '[selfheal-frozen-append]';

const FROZEN_APPEND_MESSAGE = 'local append must be finalized before';
const SANITIZED_INTERNAL_SYNC_FAILURE = /Streams (sync|join) failed: internal_error\b/;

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
 * True for the frozen-append wedge: the raw streams-crdt message when it
 * survives, or the repo's sanitized `internal_error` sync/join failure that
 * the wedge (and only non-retriable internal faults) produce.
 */
export function isFrozenLocalAppendSyncError(error: unknown): boolean {
  return collectErrorMessages(error).some(
    (message) =>
      message.includes(FROZEN_APPEND_MESSAGE) || SANITIZED_INTERNAL_SYNC_FAILURE.test(message)
  );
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
 * `restartRoomSessions` rejects while a one-shot sync is still in flight; the
 * caller counts that as a failed heal and retries later.
 */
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
    await adapter.restartRoomSessions.call(adapter, [{ kind: 'flock', flockDocId }]);
  } finally {
    await rebind();
  }
}
