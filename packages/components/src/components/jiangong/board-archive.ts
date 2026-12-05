import { useAtom, useAtomValue, useStore } from 'jotai';
import { atomWithStorage } from 'jotai/utils';
import { useMemo } from 'react';
import { getMachineRoomId } from '@lody/shared';
import { currentWorkspaceSlugAtom } from '@/atoms';
import { machineMetaCacheAtom } from '@/atoms/doc-meta';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { LOCAL_FULL_MACHINE_ID } from '@/lib/local-full-board';
import { boardSyncingAtom } from './board-freshness';
import { latestWfCards } from '../mobile/latest-wf-cards';
import { isShelvedFailure } from './wf-card-activity';
import { flattenCards, type CardItem, type ProjectGroup } from './jiangong-view';

const DAY_SECONDS = 24 * 3600;
type ArchiveChoice = 'archived' | 'restored';
const individuallyFinishedStatuses = new Set([
  'pass', 'done', 'fail', 'failed', 'review_fail', 'error', 'review_error',
  'timeout', 'lost', 'bad_accept', 'channel_error',
]);
const localChoicesAtom = atomWithStorage<Record<string, ArchiveChoice>>(
  'lody:jiangong-archive',
  {},
  undefined,
  { getOnInit: true }
);

function machineIdOf(card: CardItem) {
  return (card.main.wf as { boardMachine?: string }).boardMachine || card.main.session.machineId;
}

function archiveField(card: CardItem) {
  return `wfArchive:${card.card}`;
}

function localKey(workspace: string | null, card: CardItem) {
  return JSON.stringify([workspace, machineIdOf(card), card.card]);
}

export function pruneArchived(
  cards: CardItem[],
  archived: ReadonlySet<string>,
  parent?: string
): CardItem[] {
  return cards.flatMap((card) => {
    if (archived.has(card.card)) return pruneArchived(card.children, archived, parent);
    const children = pruneArchived(card.children, archived, card.card);
    if (card.main.wf.stub && !children.length) return [];
    return [{ ...card, children, parent, rel: parent === card.parent ? card.rel : undefined }];
  });
}

/**
 * hiddenGroups：旧做法收起的卡（机器信息上 wfHidden:<卡号> = 'yes'）。它们不在看板上，
 * 这里并进「已归档」，恢复时把 wfHidden 改回 'no'。
 */
export function useBoardArchive(groups: ProjectGroup[], nowSec: number, hiddenGroups: ProjectGroup[] = []) {
  const store = useStore();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const machines = useAtomValue(machineMetaCacheAtom);
  const workspace = useAtomValue(currentWorkspaceSlugAtom);
  const [localChoices, setLocalChoices] = useAtom(localChoicesAtom);
  const rows = useMemo(
    () =>
      groups.flatMap((group) =>
        flattenCards(group.cards)
          .filter((item) => !item.main.wf.stub)
          .map((item) => ({
            project: group.project,
            item,
            id: item.card,
            of: item.main.wf.of || item.main.wf.from,
            activity: Math.max(item.updatedAt, item.main.wf.lastOutputAt ?? 0),
          }))
      ),
    [groups]
  );
  const hiddenRows = useMemo(() => {
    const onBoard = new Set(rows.map((row) => row.id));
    const seen = new Set<string>();
    return hiddenGroups.flatMap((group) =>
      flattenCards(group.cards)
        .filter((item) => !item.main.wf.stub && !onBoard.has(item.card) && !seen.has(item.card))
        .map((item) => {
          seen.add(item.card);
          return {
            project: group.project,
            item,
            id: item.card,
            of: item.main.wf.of || item.main.wf.from,
            activity: Math.max(item.updatedAt, item.main.wf.lastOutputAt ?? 0),
          };
        })
    );
  }, [rows, hiddenGroups]);

  const { finished, archivable, archived } = useMemo(() => {
    const current = new Set(latestWfCards(rows, (row) => row.item.updatedAt));
    const finished = new Set<string>();
    const archivable = new Map<string, CardItem>();
    const archived = new Set<string>();
    const machineById = new Map(
      Object.values(machines).map((machine) => [machine.id as string, machine])
    );
    for (const row of rows) {
      const { item, activity, id } = row;
      const { status, label } = item.main.wf;
      const shelved = !item.running && isShelvedFailure(item.main.wf, activity, nowSec);
      if (!shelved && (item.running || item.tone === 'run' || item.tone === 'wait')) continue;
      const bulkEligible =
        shelved || item.tone === 'ok' || status === 'stopped' || status === '已停' || label === '已停' || !current.has(row);
      if (!bulkEligible && !individuallyFinishedStatuses.has(status ?? '')) continue;
      archivable.set(id, item);
      if (bulkEligible) finished.add(id);
      const machine = machineById.get(machineIdOf(item) ?? '');
      const synced = (machine as unknown as Record<string, unknown> | undefined)?.[
        archiveField(item)
      ];
      const choice = synced ?? localChoices[localKey(workspace, item)];
      if (
        choice === 'archived' ||
        (bulkEligible && choice !== 'restored' && activity > 0 && nowSec - activity > DAY_SECONDS)
      ) {
        archived.add(id);
      }
    }
    return { finished, archivable, archived };
  }, [rows, machines, localChoices, workspace, nowSec]);

  /** 返回真正改了几张卡；看板还在同步时返回 null（什么都没写）。 */
  async function setArchived(items: CardItem[], archive: boolean): Promise<number | null> {
    if (store.get(boardSyncingAtom)) return null;
    const choice: ArchiveChoice = archive ? 'archived' : 'restored';
    const machinePatches = new Map<string, Record<string, string>>();
    const localPatch: Record<string, ArchiveChoice> = {};
    const hiddenIds = new Set(hiddenRows.map((row) => row.id));
    let changed = 0;
    for (const item of items) {
      if (!archive && hiddenIds.has(item.card)) {
        // 旧做法收起的卡：撤掉隐藏，并记成「恢复」，免得一回来又被 24 小时规则自动归档
        const machine = machineIdOf(item);
        if (!runtime || !machine || machine === LOCAL_FULL_MACHINE_ID) continue;
        const patch = machinePatches.get(machine) ?? {};
        patch[`wfHidden:${item.card}`] = 'no';
        patch[archiveField(item)] = 'restored';
        machinePatches.set(machine, patch);
        changed += 1;
        continue;
      }
      if (!archivable.has(item.card)) continue;
      changed += 1;
      const machine = machineIdOf(item);
      if (!runtime || !machine || machine === LOCAL_FULL_MACHINE_ID) {
        localPatch[localKey(workspace, item)] = choice;
        continue;
      }
      const patch = machinePatches.get(machine) ?? {};
      patch[archiveField(item)] = choice;
      machinePatches.set(machine, patch);
    }
    if (Object.keys(localPatch).length)
      setLocalChoices((previous) => ({ ...previous, ...localPatch }));
    if (runtime) {
      await Promise.all(
        [...machinePatches].map(([machine, patch]) =>
          runtime.writer.upsertDocMeta(getMachineRoomId(machine as never), patch)
        )
      );
    }
    return changed;
  }

  return {
    finished,
    archived,
    archivedRows: [...rows.filter((row) => archived.has(row.id)), ...hiddenRows],
    canArchive: (id: string) => archivable.has(id) && !archived.has(id),
    findArchivable: (id: string) => archived.has(id) ? undefined : archivable.get(id),
    visibleFinished: (project?: string) =>
      rows
        .filter(
          (row) =>
            (!project || row.project === project) && finished.has(row.id) && !archived.has(row.id)
        )
        .map((row) => row.item),
    setArchived,
  };
}
