import { isSessionDocRoomId } from '@lody/shared';
import type { LoroRepo } from 'loro-repo';

const RECONCILE_INTERVAL_MS = 60_000;
const RECONCILE_TIMEOUT_MS = 20_000;

type HistorySummary = { count: number; lastId: string | undefined };
type Trigger = 'reconnect' | 'foreground' | 'interval';

export function startStateReconciliation({
  repo,
  canReconcile,
  getSessionHistories,
  refreshPresence,
}: {
  repo: LoroRepo;
  canReconcile: () => boolean;
  getSessionHistories: () => ReadonlyMap<string, () => HistorySummary>;
  refreshPresence?: () => void;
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

    try {
      refreshPresence?.();
      const report = await repo.sync({
        scope: 'full',
        docIds: [...histories.keys()],
        flockDocIds: [],
        retainLoadedDocs: false,
        signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(RECONCILE_TIMEOUT_MS)]),
      });
      delay =
        report.outcome === 'synced' && Date.now() - startedAt < 3_000
          ? RECONCILE_INTERVAL_MS
          : RECONCILE_INTERVAL_MS * 2;
    } catch {
      delay = RECONCILE_INTERVAL_MS * 2;
      if (!lifetime.signal.aborted) {
        console.debug('Session state reconciliation incomplete', { trigger });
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
    afterReconnect: () => void reconcile('reconnect'),
    dispose: () => {
      lifetime.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    },
  };
}
