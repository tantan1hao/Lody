import { isContainer, type LoroDoc, type LoroMap } from 'loro-crdt';

type Row = { index: number; map: LoroMap };
type AssistantRow = Row & { userId: string; key: string };

const lifecycleRank: Record<string, number> = {
  pending: 0,
  pending_apply: 0,
  seen: 1,
  processing: 2,
  handled: 3,
  failed: 3,
  canceled: 3,
};

function isMap(value: unknown): value is LoroMap {
  return isContainer(value) && value.kind() === 'Map';
}

function copyFields(target: LoroMap, source: LoroMap, skip?: ReadonlySet<string>) {
  for (const key of source.keys()) {
    if (skip?.has(key)) continue;
    const value = source.get(key);
    if (isContainer(value)) {
      target.setContainer(key, value);
    } else if (value !== undefined) {
      target.set(key, value);
    }
  }
}

function itemCount(map: LoroMap): number {
  const items = map.get('items');
  if (!isContainer(items)) return 0;
  const length = (items as { length?: unknown }).length;
  return typeof length === 'number' ? length : 0;
}

function richness(map: LoroMap): number {
  return itemCount(map) * 2 + (map.get('finished') === true ? 1 : 0);
}

function preferAssistant(current: AssistantRow, candidate: AssistantRow): AssistantRow {
  const score = richness(candidate.map) - richness(current.map);
  if (score !== 0) return score > 0 ? candidate : current;
  return candidate.key < current.key ? candidate : current;
}

const executionFields = new Set(['id', 'rpcTurnHistory', 'status', 'read', 'inputConfig']);

/**
 * List copies with the same application id are separate Loro containers.
 * Copying a reply on two peers keeps both containers after the merge, so
 * only the process executing the session may write this repair. The write
 * flag defaults off, so a reader that forgets it leaves the document unchanged.
 *
 * Moves are limited to a recovered or duplicated user turn. Same-id replies
 * are removed in place. The kept container is the richer one, then the
 * smaller container id, so a later pass does not mint another copy.
 */
export function reconcileRpcTurnHistory(doc: LoroDoc, owner = false): number {
  if (!owner) return 0;
  const list = doc.getList('history');
  const users = new Map<string, Row[]>();
  const assistants = new Map<string, AssistantRow[]>();
  const firstUsers: number[] = [];
  for (let index = 0; index < list.length; index++) {
    const map = list.get(index);
    if (!isMap(map)) continue;
    const id = map.get('id');
    if (typeof id !== 'string') continue;
    if (map.get('role') === 'user') {
      const rows = users.get(id);
      if (rows) rows.push({ index, map });
      else {
        users.set(id, [{ index, map }]);
        firstUsers.push(index);
      }
      continue;
    }
    if (map.get('role') !== 'assistant') continue;
    const userId = map.get('userTurnId');
    if (typeof userId !== 'string') continue;
    const row: AssistantRow = { index, map, userId, key: String(map.id) };
    const rows = assistants.get(id);
    if (rows) rows.push(row);
    else assistants.set(id, [row]);
  }

  const removals = new Set<number>();
  const anchored = new Set<string>();
  for (const [id, rows] of users) {
    const recovered = rows.some((row) => row.map.get('rpcTurnHistory') === true);
    if (!recovered) continue;
    anchored.add(id);
    if (rows.length < 2) continue;
    const [first, ...copies] = rows;
    const original = rows.find((row) => row.map.get('rpcTurnHistory') !== true);
    const target = first!.map;
    const progress = rows.reduce((latest, row) =>
      (lifecycleRank[String(row.map.get('status'))] ?? -1) >
      (lifecycleRank[String(latest.map.get('status'))] ?? -1)
        ? row
        : latest
    );
    if (original && original.map.id !== target.id) {
      copyFields(target, original.map, executionFields);
    }
    const status = progress.map.get('status');
    if (status !== undefined) target.set('status', status);
    const read = progress.map.get('read');
    if (read !== undefined) target.set('read', read);
    const recovery = rows.find((row) => row.map.get('rpcTurnHistory') === true);
    const recoveryConfig = recovery?.map.get('inputConfig');
    const originalConfig = original?.map.get('inputConfig');
    let config = target.get('inputConfig');
    if (!isMap(config)) {
      const available = isMap(originalConfig) ? originalConfig : recoveryConfig;
      if (isMap(available)) config = target.setContainer('inputConfig', available);
    } else if (isMap(originalConfig) && config.id !== originalConfig.id) {
      copyFields(config, originalConfig);
    }
    if (isMap(config) && isMap(recoveryConfig) && recoveryConfig.get('_lodyDeliveryKind') === 'steer') {
      config.set('_lodyDeliveryKind', 'steer');
    }
    target.set('rpcTurnHistory', true);
    for (const copy of copies) removals.add(copy.index);
  }

  const keptAssistants: AssistantRow[] = [];
  for (const rows of assistants.values()) {
    const keeper = rows.reduce((best, row) => preferAssistant(best, row));
    keptAssistants.push(keeper);
    for (const row of rows) {
      if (row.index !== keeper.index) removals.add(row.index);
    }
  }

  const followingUser = new Map(
    firstUsers.map((index, i) => [index, firstUsers[i + 1] ?? list.length])
  );
  const insertsAfter = new Map<number, AssistantRow[]>();
  for (const reply of keptAssistants) {
    if (!anchored.has(reply.userId) || removals.has(reply.index)) continue;
    const user = users.get(reply.userId)?.[0];
    if (!user) continue;
    const end = followingUser.get(user.index) ?? list.length;
    if (reply.index > user.index && reply.index < end) continue;
    removals.add(reply.index);
    const bucket = insertsAfter.get(user.index);
    if (bucket) bucket.push(reply);
    else insertsAfter.set(user.index, [reply]);
  }

  if (!removals.size) return 0;
  for (let index = list.length - 1; index >= 0; index--) {
    const replies = insertsAfter.get(index);
    if (replies) {
      for (let i = replies.length - 1; i >= 0; i--) {
        list.insertContainer(index + 1, replies[i]!.map);
      }
    }
    if (removals.has(index)) list.delete(index, 1);
  }
  doc.commit();
  return removals.size;
}
