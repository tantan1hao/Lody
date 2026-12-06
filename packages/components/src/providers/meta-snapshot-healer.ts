import { Flock } from '@loro-dev/flock-wasm';
import { createFlockAdapter, StreamsCrdt } from '@loro-dev/streams-crdt/flock';
import { streamsSnapshotCodec } from '@lody/shared';

const MIN_TAIL_BYTES = 4n * 1024n * 1024n;
const POLL_MS = 25_000;
const INITIAL_DELAY_MS = 10_000;
const FIRST_RETRY_MS = 5_000;
const MAX_RETRY_MS = 60_000;

function parseByteOffset(value: string | null): bigint | undefined {
  return value !== null && /^\d+$/.test(value) ? BigInt(value) : undefined;
}

export function startMetaSnapshotHealer({
  streamUrl,
  auth,
  isJoined,
}: {
  streamUrl: string;
  auth: () => Promise<string | undefined>;
  isJoined: () => boolean;
}): () => void {
  const lifetime = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  let retryMs = FIRST_RETRY_MS;

  const heal = async () => {
    if (lifetime.signal.aborted || !isJoined() || navigator.onLine === false) return;
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(90_000)]);
    const token = await auth();
    const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
    const request = (url: string, init?: RequestInit) =>
      fetch(url, {
        ...init,
        cache: 'no-store',
        redirect: 'error',
        signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
      });
    const head = async () => {
      const response = await request(streamUrl, { method: 'HEAD', headers });
      if (!response.ok) throw new Error(`meta HEAD returned HTTP ${response.status}`);
      const tail = parseByteOffset(response.headers.get('stream-next-offset'));
      const snapshotOffset = response.headers.get('stream-snapshot-offset');
      const snapshot =
        snapshotOffset === null || snapshotOffset === '-1' ? 0n : parseByteOffset(snapshotOffset);
      return tail === undefined || snapshot === undefined ? undefined : { tail, snapshot };
    };

    const before = await head();
    if (!before || before.tail - before.snapshot < MIN_TAIL_BYTES) return;

    // A throwaway pull-only replica contains exactly the server's data. The
    // live repo may have unacknowledged local edits that a snapshot must never publish.
    const flock = new Flock();
    let remoteSnapshotExpected = false;
    let remoteSnapshotImported = false;
    const replica = new StreamsCrdt({
      streamUrl,
      adapter: {
        ...createFlockAdapter(flock),
        applySnapshot: (bytes) => {
          flock.strictImportFile(bytes);
          remoteSnapshotImported = true;
          return flock.version();
        },
      },
      auth,
      fetch: async (url, init) => {
        const response = await request(url, init);
        if (response.ok && url === `${streamUrl}/bootstrap`) {
          const snapshotOffset = response.headers.get('stream-snapshot-offset');
          remoteSnapshotExpected = snapshotOffset !== '-1';
          remoteSnapshotImported = false;
        }
        return response;
      },
      createStreamIfMissing: false,
      snapshotCodec: streamsSnapshotCodec,
    });
    let checkpoint: { offset: string; position: bigint; bytes: Uint8Array };
    try {
      const result = await replica.catchup();
      if (!result.ok) throw new Error(`meta snapshot replay failed: ${result.error.code}`);
      if (remoteSnapshotExpected && !remoteSnapshotImported) {
        throw new Error('meta bootstrap omitted its snapshot bytes');
      }
      const offset = result.value.cursor.nextOffset;
      const position = parseByteOffset(offset);
      if (position === undefined || position - before.snapshot < MIN_TAIL_BYTES) return;
      const bytes = await streamsSnapshotCodec.compress(flock.exportFile());
      checkpoint = { offset, position, bytes };
    } finally {
      await replica.close();
    }

    if (signal.aborted || !isJoined()) return;
    const latest = await head();
    if (
      !latest ||
      checkpoint.position > latest.tail ||
      checkpoint.position - latest.snapshot < MIN_TAIL_BYTES ||
      !isJoined()
    ) {
      return;
    }

    // A PUT checkpoints the replay boundary, never the HEAD tail. Appends
    // after that boundary remain in the bootstrap suffix. OSS Streams 0.6.0
    // retains all entries even if a concurrent PUT replaces a newer snapshot.
    const response = await request(
      `${streamUrl}/snapshot/${encodeURIComponent(checkpoint.offset)}`,
      {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/octet-stream' },
        body: checkpoint.bytes.slice(),
        signal: AbortSignal.timeout(30_000),
      }
    );
    await response.body?.cancel();
    if (!response.ok) throw new Error(`meta snapshot PUT returned HTTP ${response.status}`);
  };

  const schedule = (ms: number) => {
    if (!lifetime.signal.aborted) timer = setTimeout(() => void check(), ms + Math.random() * 2500);
  };
  const check = async () => {
    let nextMs = POLL_MS;
    try {
      if (navigator.locks) {
        await navigator.locks.request(
          `lody:meta-snapshot:${streamUrl}`,
          { ifAvailable: true },
          async (lock) => {
            if (lock) await heal();
          }
        );
      } else {
        await heal();
      }
      retryMs = FIRST_RETRY_MS;
    } catch (error) {
      if (lifetime.signal.aborted) return;
      console.warn('Workspace meta snapshot maintenance failed', error);
      nextMs = retryMs;
      retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
    } finally {
      schedule(nextMs);
    }
  };

  schedule(INITIAL_DELAY_MS);
  return () => {
    lifetime.abort();
    clearTimeout(timer);
  };
}
