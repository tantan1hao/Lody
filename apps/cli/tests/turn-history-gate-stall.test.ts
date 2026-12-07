import { LoroDoc } from 'loro-crdt';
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
    cliType: 'other',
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
  const rows = readSessionHistory(reader.mirror.getState().history);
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
    reader.importFrom(producer.doc);
    expect(reader.mirror.getState().history.filter((row) => row.id === 'A')).toHaveLength(2);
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

  it('merges a later send descended from the mobile copy before the recovered copy', async () => {
    const exec = replica();
    const producer = replica();
    const reader = replica();
    // Force Loro's concurrent insertion order so the original A and its
    // descendant B precede the recovered A branch on the reader.
    producer.doc.setPeerId('1');
    exec.doc.setPeerId('2');
    producer.write((history) => {
      history.push(a.row, b.row);
    });
    reader.importFrom(producer.doc);

    const first = gate(exec, a);
    await vi.advanceTimersByTimeAsync(DEFAULT_TURN_HISTORY_GATE_TIMEOUT_MS);
    await first.gate.waitUntilOpen();
    exec.importFrom(producer.doc);
    await gate(exec, b).gate.waitUntilOpen();

    reader.importFrom(exec.doc);
    const raw = reader.mirror.getState().history;
    expect(raw.map((row) => row.id)).toEqual(['A', 'B', 'assistant:B', 'A', 'assistant:A']);
    expectPair(reader);
  });
});
