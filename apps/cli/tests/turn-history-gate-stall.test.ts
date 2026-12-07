import { LoroDoc } from 'loro-crdt';
import { Mirror } from 'loro-mirror';
import {
  buildPendingUserHistoryEntry,
  buildSessionTurnInputConfig,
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
          rpcTurnHistory: true,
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
    reconcileRpcTurnHistory(exec.doc);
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
    producer.write((history) => history.push(b.row));
    exec.importFrom(producer.doc);
    await gate(exec, b).gate.waitUntilOpen();
    reconcileRpcTurnHistory(exec.doc);
    reader.importFrom(exec.doc);
    expectPair(reader);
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
      reconcileRpcTurnHistory(exec.doc);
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
  it('recreates sender fields and original whitespace, with pending_apply for steer', () => {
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
      status: 'pending_apply',
      inputConfig: { _lodyDeliveryKind: 'steer' },
    });
    expect(history[0]?.inputConfig?._lodyHistory).toBeUndefined();
  });

  it('waits 45 seconds after the latest sync progress and emits a WARN on backfill', async () => {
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
