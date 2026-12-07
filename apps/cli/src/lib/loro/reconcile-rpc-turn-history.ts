import { isContainer, type LoroDoc, type LoroMap } from 'loro-crdt';

type Row = { index: number; map: LoroMap };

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

const executionFields = new Set(['id', 'rpcTurnHistory', 'status', 'read', 'inputConfig']);

/**
 * Loro list insertions have distinct operation IDs even when the application
 * row IDs match. Remove copies by their list index before Mirror's keyed diff
 * can send a lifecycle update to the wrong container.
 */
export function reconcileRpcTurnHistory(doc: LoroDoc): number {
  const list = doc.getList('history');
  const users = new Map<string, [Row, ...Row[]]>();
  const replies: Array<Row & { userId: string }> = [];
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
    } else if (map.get('role') === 'assistant' && map.get('rpcTurnHistory') === true) {
      const userId = map.get('userTurnId');
      if (typeof userId === 'string') replies.push({ index, map, userId });
    }
  }

  const removals = new Set<number>();
  const moves = new Map<number, Row>();
  for (const [first, ...copies] of users.values()) {
    if (!copies.length) continue;
    const rows = [first, ...copies];
    const recovered = rows.find(({ map }) => map.get('rpcTurnHistory') === true);
    if (!recovered) continue;
    const original = rows.find(({ map }) => map.get('rpcTurnHistory') !== true);
    const target = first.map;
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

    const recoveryConfig = recovered.map.get('inputConfig');
    const originalConfig = original?.map.get('inputConfig');
    let config = target.get('inputConfig');
    if (!isMap(config)) {
      const available = isMap(originalConfig) ? originalConfig : recoveryConfig;
      if (isMap(available)) config = target.setContainer('inputConfig', available);
    } else if (isMap(originalConfig) && config.id !== originalConfig.id) {
      copyFields(config, originalConfig);
    }
    if (
      isMap(config) &&
      isMap(recoveryConfig) &&
      recoveryConfig.get('_lodyDeliveryKind') === 'steer'
    ) {
      config.set('_lodyDeliveryKind', 'steer');
    }
    target.set('rpcTurnHistory', true);
    for (const { index } of copies) removals.add(index);
  }

  const followingUser = new Map(
    firstUsers.map((index, i) => [index, firstUsers[i + 1] ?? list.length])
  );
  for (const reply of replies) {
    const user = users.get(reply.userId)?.[0];
    if (!user) continue;
    // An old sender can publish its user row on either side of the local
    // copy. Keep the first position, with its own reply before the next user.
    // Also handle a reply saved while no recovery payload was available.
    if (reply.index < user.index || reply.index >= (followingUser.get(user.index) ?? list.length)) {
      moves.set(user.index, reply);
      removals.add(reply.index);
    }
  }

  if (!removals.size) return 0;
  // Clone attached containers using Loro's own copy operation. Insert and
  // delete in one commit, leaving rich text and nested items intact.
  for (let index = list.length - 1; index >= 0; index--) {
    const reply = moves.get(index);
    if (reply) list.insertContainer(index + 1, reply.map);
    if (removals.has(index)) list.delete(index, 1);
  }
  doc.commit();
  return removals.size;
}
