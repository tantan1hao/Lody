import { atom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { lodyControlConnectionStateAtom, workspaceMetaReadyAtom } from '@/atoms/control-connection';
import { currentWorkspaceSlugAtom } from '@/atoms';
import { machineMetaCacheAtom } from '@/atoms/doc-meta';
import { LOCAL_FULL_MACHINE_ID } from '@/lib/local-full-board';

export const boardSyncingAtom = atom((get) => {
  const machines = Object.values(get(machineMetaCacheAtom));
  if (machines.length === 1 && machines[0]?.id === LOCAL_FULL_MACHINE_ID) return false;
  const ready = get(workspaceMetaReadyAtom);
  const state = get(lodyControlConnectionStateAtom);
  if (ready !== null) return !ready;
  if (state === 'idle') return get(currentWorkspaceSlugAtom) !== null;
  return state !== 'online';
});

export function BoardSyncingText() {
  const { t } = useTranslation();
  return <span role="status">{t('jiangong.dataSyncing', 'Syncing…')}</span>;
}

export function BoardFreshness({ machines, now }: { machines: Iterable<unknown>; now: number }) {
  const { t } = useTranslation();
  let oldest = Infinity;
  for (const machine of machines) {
    const source = machine as { wfBoard?: { at?: unknown }; wfBoardAt?: unknown };
    let newest: number | null = null;
    for (const at of [source.wfBoardAt, source.wfBoard?.at]) {
      if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) continue;
      const atMs = at < 1e12 ? at * 1000 : at;
      if (atMs > 8.64e15) continue;
      // wfBoardAt is the small heartbeat the board sync writes when content is
      // unchanged; wfBoard.at rides the full blob. The newer of the two is the
      // machine's board freshness, so a fresh heartbeat keeps an old blob from
      // being reported as stale.
      newest = Math.max(newest ?? -Infinity, atMs);
    }
    if (newest !== null) oldest = Math.min(oldest, newest);
  }
  if (!Number.isFinite(oldest)) return null;
  const elapsed = Math.max(0, now - oldest);
  const stale = elapsed > 10 * 60_000;
  return (
    <div className="flex flex-wrap items-center gap-x-2 px-2 py-1 text-xs text-muted-foreground">
      <time dateTime={new Date(oldest).toISOString()}>
        {t('jiangong.dataAge', 'Data {{count}} min ago', { count: Math.floor(elapsed / 60_000) })}
      </time>
      {stale ? (
        <>
          <span>{t('jiangong.dataStale', 'Stale data')}</span>
          <button
            className="min-h-8 underline"
            type="button"
            onClick={() => window.location.reload()}
          >
            {t('common.refresh', 'Refresh')}
          </button>
        </>
      ) : null}
    </div>
  );
}
