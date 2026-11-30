import { afterEach, describe, expect, it, vi } from 'vitest';
import { LoroRepo } from 'loro-repo';
import { StreamsTransportAdapter } from 'loro-repo/transport/streams';
import { rebuildFlockDocStreamsSession } from './streams-session-self-heal';

type SessionView = {
  closed: boolean;
  flock: unknown;
  refCount: number;
  stream: { frozenLocalAppend?: unknown };
};

const sessionsOf = (adapter: StreamsTransportAdapter) =>
  (adapter as unknown as { flockDocSessions: Map<string, SessionView> }).flockDocSessions;

describe('rebuildFlockDocStreamsSession against real loro-repo 0.20 internals', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('replaces the wedged StreamsCrdt with a fresh one over the SAME replica and keeps the room joined', async () => {
    // No network: every Streams request fails as a retriable network error.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('offline in test');
      })
    );
    const repo = await LoroRepo.create({});
    const cursors = new Map<string, unknown>();
    const remoteCursorStore = {
      load: vi.fn(async (url: string) => cursors.get(url) as never),
      save: vi.fn(async (cursor: { streamUrl: string }) => {
        cursors.set(cursor.streamUrl, cursor);
      }),
      delete: vi.fn(async (url: string) => {
        cursors.delete(url);
      }),
    };
    const adapter = new StreamsTransportAdapter({
      bucketId: 'bucket',
      metaStreamId: 'meta',
      flockDocStreamId: (id: string) => id,
      baseUrl: 'http://127.0.0.1:9',
      auth: async () => 'test',
      remoteCursorStore,
      // Same durability barriers production wires (streams-transport.ts).
      onPersistDoc: async () => {},
      onPersistMeta: async () => {},
      onPersistFlockDoc: async () => {},
    } as never);
    await repo.addTransport('streams', adapter, { ephemeral: true }).catch(() => undefined);

    const flockDocId = 'ws:machine:m1';
    const handle = await repo.openFlockDoc(flockDocId);
    const sub = await handle.joinRoom();
    await vi.waitFor(() => expect(sessionsOf(adapter).get(flockDocId)).toBeDefined());
    const before = sessionsOf(adapter).get(flockDocId)!;
    // Simulate the wedge: a parked frozen pending append on the live syncer.
    before.stream.frozenLocalAppend = { source: 'pending', pendingCount: 1 };

    await rebuildFlockDocStreamsSession(repo, flockDocId);

    await vi.waitFor(() => {
      const after = sessionsOf(adapter).get(flockDocId);
      expect(after).toBeDefined();
      expect(after).not.toBe(before);
    });
    const after = sessionsOf(adapter).get(flockDocId)!;
    expect(before.closed).toBe(true);
    expect(after.closed).toBe(false);
    expect(after.stream).not.toBe(before.stream);
    expect(after.stream.frozenLocalAppend).toBeUndefined();
    // Same replica: holders of handle.flock keep writing into the synced doc.
    expect(after.flock).toBe(handle.flock);
    expect((await repo.openFlockDoc(flockDocId)).flock).toBe(handle.flock);
    // The durable remote cursor is never dropped (no forced re-bootstrap).
    expect(remoteCursorStore.delete).not.toHaveBeenCalled();
    // The repo room was rebound onto the fresh session.
    expect(after.refCount).toBeGreaterThan(0);

    sub.unsubscribe();
    await repo.destroy();
  });
});
