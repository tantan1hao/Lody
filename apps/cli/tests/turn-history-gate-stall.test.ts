import { LoroDoc, LoroList, LoroMap } from 'loro-crdt';
import { Mirror } from 'loro-mirror';
import {
  buildPendingUserHistoryEntry,
  buildSessionTurnInputConfig,
  readSessionHistory,
  sessionDocSchema,
  type SessionHistoryInput,
  type SessionId,
} from '@lody/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reconcileRpcTurnHistory } from '../src/lib/loro/reconcile-rpc-turn-history';
import { insertRecoveredUserTurn } from '../src/session/rpc-turn-history';
import {
  DEFAULT_TURN_HISTORY_GATE_TIMEOUT_MS,
  TurnHistoryGate,
  type TurnHistoryGateOpenReason,
} from '../src/session/turn-history-gate';
import type { Logger } from '../src/utils/logger';

const sessionId = 'session-1' as SessionId;
const logger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;
const textA = '第一条\n  原文中的空格保留。';

function turn(id: string, text: string, timestamp: string) {
  const userId = 'local:owner';
  const inputBlocks = [{ type: 'text' as const, text }];
  const inputConfig = buildSessionTurnInputConfig({
    inputBlocks,
    prompt: text,
    cliType: 'custom',
    agentType: 'synthetic',
  });
  const entry = buildPendingUserHistoryEntry({ userId, inputBlocks, timestamp, inputConfig });
  if (!entry) throw new Error('Invalid synthetic user turn');
  return {
    offer: { sessionId, userId, userTurnId: id, timestamp, inputConfig },
    row: { ...entry, id },
  };
}

const a = turn('A', textA, '2026-12-07T02:30:05.000Z');
const b = turn('B', '第二条', '2026-12-07T02:30:25.000Z');

function replica() {
  const doc = new LoroDoc();
  const mirror = new Mirror({
    doc,
    schema: sessionDocSchema,
    initialState: { session: { id: sessionId }, history: [] },
    ignoreUnknownProperties: true,
  });
  return {
    mirror,
    doc,
    importFrom(source: LoroDoc) {
      source.commit();
      doc.import(source.export({ mode: 'update' }));
    },
    write(update: (history: SessionHistoryInput[]) => void) {
      mirror.setState((state) => {
        update(state.history);
        return state;
      });
    },
  };
}

function gate(exec: ReturnType<typeof replica>, user: typeof a) {
  const reasons: TurnHistoryGateOpenReason[] = [];
  const gate = TurnHistoryGate.waitForUserTurn({
    logger,
    sessionId,
    userTurnId: user.offer.userTurnId,
    readHistory: async () => exec.mirror.getState().history,
    subscribeHistory: (listener) => exec.mirror.subscribe(listener),
    recoverUserTurn: async () => {
      let written = false;
      exec.write((history) => {
        written = insertRecoveredUserTurn(history, user.offer);
      });
      return written;
    },
    onBeforeOpen: async (reason) => {
      reasons.push(reason);
      exec.write((history) => {
        const index = history.findIndex((entry) => entry.id === user.row.id);
        if (index === -1) throw new Error('Reply has no user row');
        history.splice(index + 1, 0, {
          id: 'assistant:' + user.row.id,
          userTurnId: user.row.id,
          role: 'assistant',
          timestamp: user.row.timestamp,
          fileDiff: [],
          items: [],
          finished: true,
        });
      });
    },
  });
  return { gate, reasons };
}

function expectPair(reader: ReturnType<typeof replica>) {
  const rows = reader.mirror.getState().history;
  expect(rows.map((row) => row.id)).toEqual(['A', 'assistant:A', 'B', 'assistant:B']);
  expect(rows[0]?.items?.[0]?.text).toBe(textA);
}

async function runB(exec: ReturnType<typeof replica>) {
  exec.write((rows) => rows.push(b.row));
  await gate(exec, b).gate.waitUntilOpen();
}

describe('RPC turn history across independent replicas', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('stalled: closes A at the deadline and releases B with A’s original text', async () => {
    const exec = replica();
    const reader = replica();
    const first = gate(exec, a);
    // B's user row syncs while A still owns execution.
    exec.write((history) => history.push(b.row));
    const second = first.gate.waitUntilOpen().then(() => gate(exec, b).gate.waitUntilOpen());
    await vi.advanceTimersByTimeAsync(DEFAULT_TURN_HISTORY_GATE_TIMEOUT_MS - 1);
    expect(exec.mirror.getState().history.map((row) => row.id)).toEqual(['B']);
    await vi.advanceTimersByTimeAsync(1);
    await second;
    expect(first.reasons).toEqual(['user-turn-recovered']);
    reader.importFrom(exec.doc);
    expectPair(reader);
  });

  it('late_copy: a concurrent original does not add a row or move the answer', async () => {
    const exec = replica();
    const producer = replica();
    const reader = replica();
    producer.write((history) => history.push(a.row));
    const first = gate(exec, a);
    await vi.advanceTimersByTimeAsync(DEFAULT_TURN_HISTORY_GATE_TIMEOUT_MS);
    await first.gate.waitUntilOpen();
    await runB(exec);
    reader.importFrom(exec.doc);
    expectPair(reader);
    exec.importFrom(producer.doc);
    expect(exec.mirror.getState().history.filter((row) => row.id === 'A')).toHaveLength(2);
    reconcileRpcTurnHistory(exec.doc, true);
    reader.importFrom(exec.doc);
    expectPair(reader);
  });

  it('normal: releases on sync without authoring a copy', async () => {
    const exec = replica();
    const producer = replica();
    const reader = replica();
    const first = gate(exec, a);
    await vi.advanceTimersByTimeAsync(1_000);
    producer.write((history) => history.push(a.row));
    exec.importFrom(producer.doc);
    await first.gate.waitUntilOpen();
    expect(first.reasons).toEqual(['user-turn-synced']);
    // The producer can send B from a replica that still only knows A, even
    // though A's reply has already committed at the execution end.
    // That reply is not a recovered row, so the executor leaves the merge
    // order alone. Moving every late reply is what duplicated rows.
    producer.write((history) => history.push(b.row));
    exec.importFrom(producer.doc);
    await gate(exec, b).gate.waitUntilOpen();
    const merged = exec.mirror.getState().history.map((row) => row.id);
    expect(reconcileRpcTurnHistory(exec.doc, true)).toBe(0);
    reader.importFrom(exec.doc);
    expect(reader.mirror.getState().history.map((row) => row.id)).toEqual(merged);
    expect(merged.filter((id) => id === 'A')).toEqual(['A']);
    expect(reader.mirror.getState().history[0]?.items?.[0]?.text).toBe(textA);
    expect(
      reader.mirror.getState().history.some((row) => row.role === 'user' && row.rpcTurnHistory)
    ).toBe(false);
  });

  it('mobile_first: keeps the answer behind the question on a reader that has A first', async () => {
    const exec = replica();
    const producer = replica();
    const reader = replica();
    producer.write((history) => history.push(a.row));
    reader.importFrom(producer.doc);
    const first = gate(exec, a);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(first.gate.isOpen).toBe(false);
    expect(reader.mirror.getState().history.map((row) => row.id)).toEqual(['A']);
    exec.importFrom(producer.doc);
    await first.gate.waitUntilOpen();
    await runB(exec);
    reader.importFrom(exec.doc);
    expectPair(reader);
    expect(reader.mirror.getState().history.filter((row) => row.id === 'A')).toHaveLength(1);
  });

  it.each([
    ['1', '2'],
    ['2', '1'],
  ])(
    'merges the original under peer order %s/%s before finalization',
    async (producerPeer, executorPeer) => {
      const exec = replica();
      const producer = replica();
      const reader = replica();
      // Force Loro's concurrent insertion order so the original A and its
      // descendant B precede the recovered A branch on the reader.
      producer.doc.setPeerId(producerPeer);
      exec.doc.setPeerId(executorPeer);
      producer.write((history) => {
        history.push({ ...a.row, replyToId: 'older-row' }, b.row);
      });
      reader.importFrom(producer.doc);

      const first = gate(exec, a);
      await vi.advanceTimersByTimeAsync(DEFAULT_TURN_HISTORY_GATE_TIMEOUT_MS);
      await first.gate.waitUntilOpen();
      exec.importFrom(producer.doc);
      const before = exec.mirror.getState().history.filter((row) => row.id === 'A');
      expect(before).toHaveLength(2);
      expect(Boolean(before[0].rpcTurnHistory)).toBe(producerPeer === '2');
      reconcileRpcTurnHistory(exec.doc, true);
      exec.write((rows) => {
        const user = rows.find((row) => row.id === 'A')!;
        user.status = 'handled';
      });
      await gate(exec, b).gate.waitUntilOpen();

      reader.importFrom(exec.doc);
      expectPair(reader);
      expect(reader.mirror.getState().history[0]).toMatchObject({
        id: 'A',
        status: 'handled',
        replyToId: 'older-row',
      });
    }
  );
  it('recreates sender fields and original whitespace, with processing for an applied steer', () => {
    const text = '  问题\n  ';
    const history: SessionHistoryInput[] = [];
    expect(
      insertRecoveredUserTurn(
        history,
        {
          ...a.offer,
          inputConfig: {
            ...a.offer.inputConfig,
            inputBlocks: [{ type: 'text', text }],
            _lodyHistory: { clientNonce: 'nonce', replyToId: 'parent', status: 'pending_apply' },
          },
        },
        true
      )
    ).toBe(true);
    expect(history[0]).toMatchObject({
      id: a.row.id,
      items: [{ type: 'text', text }],
      clientNonce: 'nonce',
      replyToId: 'parent',
      status: 'processing',
      read: true,
      inputConfig: { _lodyDeliveryKind: 'steer' },
    });
    expect(history[0]?.inputConfig?._lodyHistory).toBeUndefined();
    const plain: SessionHistoryInput[] = [];
    insertRecoveredUserTurn(plain, a.offer, false);
    expect(plain[0]).toMatchObject({ status: 'processing', read: true });
    expect(plain[0]?.inputConfig?._lodyDeliveryKind).toBeUndefined();
  });

  it('opens 45 seconds after the last backlog progress when that is inside the cap', async () => {
    let progressAt = 0;
    const recover = vi.fn(async () => true);
    const gate = TurnHistoryGate.waitForUserTurn({
      logger,
      sessionId,
      userTurnId: 'progress',
      readHistory: async () => [],
      subscribeHistory: () => undefined,
      lastSyncProgressAt: () => progressAt,
      recoverUserTurn: recover,
    });
    await vi.advanceTimersByTimeAsync(40_000);
    progressAt = Date.now();
    await vi.advanceTimersByTimeAsync(44_999);
    expect(recover).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await gate.waitUntilOpen();
    expect(recover).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Recovered user turn progress')
    );
  });

  it('caps continued backlog progress at 2 minutes from the start of the wait', async () => {
    let progressAt = 0;
    const recover = vi.fn(async () => true);
    const gate = TurnHistoryGate.waitForUserTurn({
      logger,
      sessionId,
      userTurnId: 'capped',
      readHistory: async () => [],
      subscribeHistory: () => undefined,
      lastSyncProgressAt: () => progressAt,
      recoverUserTurn: recover,
    });
    await vi.advanceTimersByTimeAsync(40_000);
    progressAt = Date.now();
    await vi.advanceTimersByTimeAsync(40_000);
    progressAt = Date.now();
    await vi.advanceTimersByTimeAsync(39_999);
    expect(recover).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await gate.waitUntilOpen();
    expect(recover).toHaveBeenCalledOnce();
  });

  it('allows the reply to be written when the RPC payload is unavailable', async () => {
    const writeReply = vi.fn();
    const gate = TurnHistoryGate.waitForUserTurn({
      logger,
      sessionId,
      userTurnId: 'missing',
      readHistory: async () => [],
      subscribeHistory: () => undefined,
      onBeforeOpen: async (reason) => writeReply(reason),
    });
    await vi.advanceTimersByTimeAsync(45_000);
    await gate.waitUntilOpen();
    expect(writeReply).toHaveBeenCalledWith('user-turn-unavailable');
  });
});

function pushUser(list: LoroList, id: string, recovered: boolean) {
  const map = list.insertContainer(list.length, new LoroMap());
  map.set('role', 'user');
  map.set('id', id);
  map.set('status', 'processing');
  if (recovered) map.set('rpcTurnHistory', true);
  return map;
}

function pushAssistant(list: LoroList, id: string, userId: string, text: string) {
  const map = list.insertContainer(list.length, new LoroMap());
  map.set('role', 'assistant');
  map.set('id', id);
  map.set('userTurnId', userId);
  map.set('finished', text.length > 0);
  const items = map.setContainer('items', new LoroList());
  if (text) {
    const item = items.insertContainer(0, new LoroMap());
    item.set('type', 'text');
    item.set('text', text);
  }
  return map;
}

function historyIds(doc: LoroDoc) {
  return doc
    .getList('history')
    .toJSON()
    .map((row) => (row as { id?: string }).id);
}

describe('turn history repair ownership', () => {
  it('does not move an ordinary reply that arrived after the next question', () => {
    const doc = new LoroDoc();
    const list = doc.getList('history');
    pushUser(list, 'A', false);
    pushUser(list, 'B', false);
    pushAssistant(list, 'assistant:A', 'A', 'answer');
    doc.commit();
    expect(reconcileRpcTurnHistory(doc, true)).toBe(0);
    expect(historyIds(doc)).toEqual(['A', 'B', 'assistant:A']);
  });

  it('moves a recovered reply back under its question', () => {
    const doc = new LoroDoc();
    const list = doc.getList('history');
    pushUser(list, 'A', true);
    pushUser(list, 'B', false);
    pushAssistant(list, 'assistant:A', 'A', 'answer');
    doc.commit();
    expect(reconcileRpcTurnHistory(doc, true)).toBeGreaterThan(0);
    expect(historyIds(doc)).toEqual(['A', 'assistant:A', 'B']);
  });

  it('deletes a duplicate reply in place and keeps the container that has the text', () => {
    const doc = new LoroDoc();
    const list = doc.getList('history');
    pushUser(list, 'A', true);
    const full = pushAssistant(list, 'assistant:A', 'A', 'live answer');
    pushAssistant(list, 'assistant:A', 'A', '');
    const fullId = String(full.id);
    doc.commit();
    reconcileRpcTurnHistory(doc, true);
    expect(historyIds(doc)).toEqual(['A', 'assistant:A']);
    expect(list.toJSON()[1]).toMatchObject({ items: [{ text: 'live answer' }] });
    expect(String((list.get(1) as LoroMap).id)).toBe(fullId);
  });

  it('keeps one reply when a reader and the executor both open the same disordered history', () => {
    const base = new LoroDoc();
    const list = base.getList('history');
    pushAssistant(list, 'assistant:A', 'A', 'live');
    pushUser(list, 'A', true);
    pushUser(list, 'B', false);
    base.commit();
    const snapshot = base.export({ mode: 'snapshot' });
    const executor = new LoroDoc();
    const reader = new LoroDoc();
    executor.setPeerId('1');
    reader.setPeerId('2');
    executor.import(snapshot);
    reader.import(snapshot);
    const before = reader.getList('history').toJSON();
    expect(reconcileRpcTurnHistory(reader, false)).toBe(0);
    expect(reader.getList('history').toJSON()).toEqual(before);
    expect(reconcileRpcTurnHistory(executor, true)).toBeGreaterThan(0);
    const merged = new LoroDoc();
    merged.import(executor.export({ mode: 'update' }));
    merged.import(reader.export({ mode: 'update' }));
    expect(historyIds(merged)).toEqual(['A', 'assistant:A', 'B']);
    expect(
      merged
        .getList('history')
        .toJSON()
        .filter((row) => (row as { role?: string }).role === 'assistant')
    ).toHaveLength(1);
  });

  it('collapses two peers that both moved the same reply down to one', () => {
    const base = new LoroDoc();
    const list = base.getList('history');
    pushAssistant(list, 'assistant:A', 'A', 'live');
    pushUser(list, 'A', true);
    pushUser(list, 'B', false);
    base.commit();
    const snapshot = base.export({ mode: 'snapshot' });
    const left = new LoroDoc();
    const right = new LoroDoc();
    left.setPeerId('1');
    right.setPeerId('2');
    left.import(snapshot);
    right.import(snapshot);
    reconcileRpcTurnHistory(left, true);
    reconcileRpcTurnHistory(right, true);
    const merged = new LoroDoc();
    merged.import(left.export({ mode: 'update' }));
    merged.import(right.export({ mode: 'update' }));
    reconcileRpcTurnHistory(merged, true);
    const replies = merged
      .getList('history')
      .toJSON()
      .filter((row) => (row as { id?: string }).id === 'assistant:A');
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ items: [{ text: 'live' }] });
    expect(historyIds(merged)).toEqual(['A', 'assistant:A', 'B']);

    const againLeft = new LoroDoc();
    const againRight = new LoroDoc();
    againLeft.setPeerId('1');
    againRight.setPeerId('2');
    const settled = merged.export({ mode: 'snapshot' });
    againLeft.import(settled);
    againRight.import(settled);
    reconcileRpcTurnHistory(againLeft, true);
    reconcileRpcTurnHistory(againRight, true);
    const again = new LoroDoc();
    again.import(againLeft.export({ mode: 'update' }));
    again.import(againRight.export({ mode: 'update' }));
    expect(
      again
        .getList('history')
        .toJSON()
        .filter((row) => (row as { id?: string }).id === 'assistant:A')
    ).toHaveLength(1);
  });

  it('shows one reply to a reader when the raw list still has two copies', () => {
    const history = [
      { id: 'A', role: 'user', rpcTurnHistory: true },
      {
        id: 'assistant:A',
        role: 'assistant',
        userTurnId: 'A',
        items: [{ type: 'text', text: 'live' }],
        finished: false,
      },
      {
        id: 'assistant:A',
        role: 'assistant',
        userTurnId: 'A',
        items: [],
        finished: false,
      },
      { id: 'B', role: 'user' },
    ];
    expect(readSessionHistory(history).map((row) => row.id)).toEqual(['A', 'assistant:A', 'B']);
    expect(readSessionHistory(history)[1]).toMatchObject({ items: [{ text: 'live' }] });
  });
});
