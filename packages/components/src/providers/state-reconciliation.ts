import { isSessionDocRoomId } from '@lody/shared';
import type { LoroRepo } from 'loro-repo';

const RECONCILE_INTERVAL_MS = 60_000;
const META_TIMEOUT_MS = 5_000;
const DOCUMENT_TIMEOUT_MS = 12_000;

type HistorySummary = { count: number; lastId: string | undefined };
type Trigger = 'reconnect' | 'foreground' | 'interval';

export function startStateReconciliation({
  repo,
  canReconcile,
  getSessionHistories,
  refreshPresence,
  withReconnectConnection,
}: {
  repo: LoroRepo;
  canReconcile: () => boolean;
  getSessionHistories: () => ReadonlyMap<string, () => HistorySummary>;
  refreshPresence?: () => void;
  withReconnectConnection?: (sync: () => Promise<void>) => Promise<void>;
}) {
  const lifetime = new AbortController();
  let inFlight = false;
  let pending: Trigger | undefined;
  let delay = RECONCILE_INTERVAL_MS;
  let timer: ReturnType<typeof setTimeout>;

  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void reconcile('interval'), delay);
  };

  const reconcile = async (trigger: Trigger) => {
    if (lifetime.signal.aborted) return;
    if (inFlight) {
      if (trigger !== 'interval') pending = trigger;
      return;
    }
    if (!canReconcile() || (trigger === 'interval' && document.visibilityState !== 'visible')) {
      schedule();
      return;
    }

    inFlight = true;
    clearTimeout(timer);
    const startedAt = Date.now();
    const histories = getSessionHistories();
    const before = new Map(Array.from(histories, ([id, read]) => [id, read()]));
    const metadataChanged = new Set<string>();
    const watch = repo.watch((event) => {
      if (
        event.kind !== 'doc-metadata' ||
        event.by === 'local' ||
        !isSessionDocRoomId(event.docId)
      ) {
        return;
      }
      if ('title' in event.patch || 'status' in event.patch || 'isArchived' in event.patch) {
        metadataChanged.add(event.docId);
      }
    });

    const incomplete: Array<{ scope: 'meta' | 'doc'; reason: string }> = [];
    const sync = async () => {
      const docIds = [...histories.keys()];
      const lanes =
        trigger === 'reconnect' ? (['doc', 'meta'] as const) : (['meta', 'doc'] as const);
      for (const scope of lanes) {
        if (lifetime.signal.aborted) break;
        if (scope === 'doc' && docIds.length === 0) continue;
        const timeout = AbortSignal.timeout(
          scope === 'meta' ? META_TIMEOUT_MS : DOCUMENT_TIMEOUT_MS
        );
        try {
          const report = await repo.sync({
            scope,
            docIds,
            flockDocIds: [],
            retainLoadedDocs: false,
            signal: AbortSignal.any([lifetime.signal, timeout]),
          });
          if (report.outcome !== 'synced') incomplete.push({ scope, reason: report.outcome });
        } catch (error) {
          incomplete.push({
            scope,
            reason: timeout.aborted
              ? 'deadline'
              : error instanceof Error
                ? error.name
                : 'sync-error',
          });
        }
      }
    };

    try {
      if (trigger === 'reconnect' && withReconnectConnection) {
        await withReconnectConnection(sync);
      } else {
        refreshPresence?.();
        await sync();
      }
      delay =
        incomplete.length === 0 && Date.now() - startedAt < 3_000
          ? RECONCILE_INTERVAL_MS
          : RECONCILE_INTERVAL_MS * 2;
      if (incomplete.length && !lifetime.signal.aborted) {
        console.debug('Session state reconciliation incomplete', { trigger, incomplete });
      }
    } finally {
      watch.unsubscribe();
      inFlight = false;
      if (!lifetime.signal.aborted) {
        const historyChanged: string[] = [];
        for (const [id, read] of histories) {
          const previous = before.get(id);
          const current = read();
          if (
            previous &&
            (previous.count !== current.count || previous.lastId !== current.lastId)
          ) {
            historyChanged.push(id);
          }
        }
        if (metadataChanged.size || historyChanged.length) {
          console.debug('Session state reconciled', {
            trigger,
            metadataChanged: [...metadataChanged].slice(0, 20),
            historyChanged: historyChanged.slice(0, 20),
          });
        }
        const followUp = pending;
        pending = undefined;
        if (followUp) void reconcile(followUp);
        else schedule();
      }
    }
  };

  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible') void reconcile('foreground');
  };
  document.addEventListener('visibilitychange', onVisibilityChange);
  schedule();

  return {
    afterReconnect: () => reconcile('reconnect'),
    dispose: () => {
      lifetime.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    },
  };
}
