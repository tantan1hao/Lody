import { describe, expect, it } from 'vitest';
import { StreamsCrdt } from '@loro-dev/streams-crdt';

/**
 * 12-04 线上日志里的 `direct local append must be finalized before pending append`：
 * 实时写入（direct）还停在冻结追加上时，同步（pending）进来就抛错，之后每次同步都失败。
 * 这里直接跑依赖包里的两个方法（patches/@loro-dev__streams-crdt@0.15.1.patch 改的就是它们）。
 */
type Frozen = { source: 'direct' | 'pending'; acknowledged?: unknown };
type Proto = {
  getOrCreateFrozenLocalAppend(
    this: unknown,
    cursor: unknown,
    batch: { updates: Uint8Array[] },
    pendingCount?: number
  ): Promise<Frozen>;
  syncOnce(this: unknown, operation: string): Promise<unknown>;
};
const proto = (StreamsCrdt as unknown as { prototype: Proto }).prototype;

function liveWriteParked() {
  const acked: Array<{ epoch: number; seq: number }> = [];
  const state = {
    frozenLocalAppend: { source: 'direct' } as Frozen | undefined,
    encodeUpdateItems: null,
    createCurrentProducerSession: () => ({ producerEpoch: 1, producerSeq: 5 }),
    appendFrozenLocalBatchRemote: async (frozen: Frozen) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { cursor: {}, producerAck: { epoch: 1, seq: frozen.source === 'direct' ? 4 : 5 } };
    },
    commitProducerAck(ack: { epoch: number; seq: number }) {
      acked.push(ack);
      state.frozenLocalAppend = undefined;
    },
  };
  return { state, acked };
}

describe('StreamsCrdt: sync while a live write is still parked', () => {
  it('finishes the parked live write first instead of failing the sync', async () => {
    const { state, acked } = liveWriteParked();
    const batch = { updates: [new Uint8Array([1])] };
    const frozen = await proto.getOrCreateFrozenLocalAppend.call(state, {}, batch, 1);
    expect(frozen.source).toBe('pending');
    expect(acked).toEqual([{ epoch: 1, seq: 4 }]);
    expect(state.frozenLocalAppend).toBe(frozen);
  });

  it('several syncs racing the same parked live write all get through', async () => {
    const { state } = liveWriteParked();
    const batch = { updates: [new Uint8Array([1])] };
    const results = await Promise.allSettled(
      [1, 2, 3].map(() => proto.getOrCreateFrozenLocalAppend.call(state, {}, batch, 1))
    );
    const errors = results.flatMap((r) => (r.status === 'rejected' ? [String(r.reason)] : []));
    expect(errors).toEqual([]);
  });

  it('still refuses a live write on top of a parked sync batch', async () => {
    const { state } = liveWriteParked();
    state.frozenLocalAppend = { source: 'pending' };
    await expect(
      proto.getOrCreateFrozenLocalAppend.call(state, {}, { updates: [] }, undefined)
    ).rejects.toThrow('pending local append must be finalized before direct append');
  });

  it('syncOnce finalizes and appends inside the exclusive queue that live writes use', async () => {
    const order: string[] = [];
    let inExclusive = false;
    const state = {
      resolveInitialRemoteState: async () => {
        order.push(`resolve:${inExclusive}`);
        return { cursor: { serverLowerBoundVersion: 0 } };
      },
      enqueueExclusive: async (task: () => Promise<unknown>) => {
        inExclusive = true;
        try {
          return await task();
        } finally {
          inExclusive = false;
        }
      },
      finalizeDirectLocalAppendIfNeeded: async (initial: unknown) => {
        order.push(`finalize:${inExclusive}`);
        return initial;
      },
      exportUpdates: () => {
        order.push(`export:${inExclusive}`);
        return { batch: { updates: [] } };
      },
      appendLocalBatchDurably: async (cursor: unknown) => {
        order.push(`append:${inExclusive}`);
        return { cursor };
      },
    };
    await proto.syncOnce.call(state, 'sync');
    expect(order).toEqual(['resolve:false', 'finalize:true', 'export:true', 'append:true']);
  });
});
