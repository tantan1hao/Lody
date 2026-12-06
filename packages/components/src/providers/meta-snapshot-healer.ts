import { Flock } from '@loro-dev/flock-wasm';
import {
  createFlockAdapter,
  createInitialRemoteCursor,
  InMemoryRemoteCursorStore,
  StreamsCrdt,
  type VersionVector,
} from '@loro-dev/streams-crdt/flock';
import { streamsSnapshotCodec } from '@lody/shared';
import { fetchWithSnapshotProgress, putSnapshotWithProgress } from './meta-snapshot-transfer';

const MIN_TAIL_BYTES = 4n * 1024n * 1024n;
const POLL_MS = 25_000;
const INITIAL_DELAY_MS = 10_000;
const FIRST_RETRY_MS = 5_000;
const INCOMPLETE_REPLAY_RETRY_MS = 5 * 60_000;
const MAX_RETRY_MS = 20 * 60_000;
const MIN_HEAL_INTERVAL_MS = 10 * 60_000;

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
  const signal = lifetime.signal;
  const deferKey = `lody:meta-snapshot:defer:${streamUrl}`;
  let timer: ReturnType<typeof setTimeout>;
  let running = false;
  let retryMs = FIRST_RETRY_MS;
  let deferUntil = 0;
  let replay: ReturnType<typeof createReplay> | undefined;
  let checkpoint: { offset: string; position: bigint; bytes: Uint8Array } | undefined;

  const canCheck = () =>
    !signal.aborted &&
    document.visibilityState === 'visible' &&
    isJoined() &&
    navigator.onLine !== false;
  const defer = (ms: number) => {
    deferUntil = Date.now() + ms;
    try {
      const sharedUntil = Number(localStorage.getItem(deferKey)) || 0;
      localStorage.setItem(deferKey, String(Math.max(sharedUntil, deferUntil)));
    } catch {
      // The runtime still honors its own deadline when storage is unavailable.
    }
  };
  const deferred = () => {
    let sharedUntil = 0;
    try {
      sharedUntil = Number(localStorage.getItem(deferKey)) || 0;
    } catch {
      // Storage may be disabled.
    }
    return Date.now() < Math.max(deferUntil, sharedUntil);
  };

  function createReplay() {
    const flock = new Flock();
    const cursorStore = new InMemoryRemoteCursorStore<VersionVector>();
    let needsNewSnapshot = false;
    const replica = new StreamsCrdt({
      streamUrl,
      adapter: createFlockAdapter(flock),
      auth,
      remoteCursorStore: cursorStore,
      fetch: (url, init) => {
        if (url === `${streamUrl}/bootstrap`) {
          // A 410 makes the library fall back to multipart bootstrap. Use a
          // fresh snapshot boundary instead of streaming a SQLite iterator.
          needsNewSnapshot = true;
          throw new Error('Meta replay cursor was superseded');
        }
        return fetchWithSnapshotProgress(url, {
          ...init,
          signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
        });
      },
      createStreamIfMissing: false,
      reconnectConfig: { initialSyncHardTimeoutMs: 0 },
      snapshotCodec: streamsSnapshotCodec,
    });
    return {
      close: () => replica.close(),
      async capture(snapshotOffset: string | null, headers: HeadersInit | undefined) {
        if (!(await cursorStore.load(streamUrl))) {
          // Both endpoints materialize their response on the OSS server before
          // sending it. A slow client can hold an open SQLite iterator when
          // using multipart bootstrap, blocking other requests to that store.
          if (snapshotOffset !== null) {
            const response = await fetchWithSnapshotProgress(
              `${streamUrl}/snapshot/${encodeURIComponent(snapshotOffset)}`,
              { headers, signal }
            );
            if (!response.ok || response.headers.get('stream-snapshot-offset') !== snapshotOffset) {
              await response.body?.cancel();
              throw new Error(
                `meta snapshot read failed at its advertised boundary (HTTP ${response.status})`
              );
            }
            const bytes = await streamsSnapshotCodec.decompress(
              new Uint8Array(await response.arrayBuffer())
            );
            flock.strictImportFile(bytes);
          }
          await cursorStore.save(
            createInitialRemoteCursor({
              streamUrl,
              nextOffset: snapshotOffset ?? '0',
              serverLowerBoundVersion: flock.version(),
            })
          );
        }
        const result = await replica.catchup();
        if (!result.ok) throw new Error(`meta snapshot replay failed: ${result.error.code}`);
        const offset = result.value.cursor.nextOffset;
        const position = parseByteOffset(offset);
        if (position === undefined) return;
        const bytes = await streamsSnapshotCodec.compress(flock.exportFile());
        return { offset, position, bytes };
      },
      get needsNewSnapshot() {
        return needsNewSnapshot;
      },
    };
  }

  const releaseReplay = async () => {
    const previous = replay;
    replay = undefined;
    await previous?.close();
  };

  const heal = async () => {
    if (!canCheck()) return;
    const token = await auth();
    const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
    const head = async () => {
      const response = await fetchWithSnapshotProgress(streamUrl, {
        method: 'HEAD',
        headers,
        signal,
      });
      if (!response.ok) throw new Error(`meta HEAD returned HTTP ${response.status}`);
      const tail = parseByteOffset(response.headers.get('stream-next-offset'));
      const header = response.headers.get('stream-snapshot-offset');
      const snapshotOffset = header === '-1' ? null : header;
      const snapshot = snapshotOffset === null ? 0n : parseByteOffset(snapshotOffset);
      return tail === undefined || snapshot === undefined
        ? undefined
        : { tail, snapshot, snapshotOffset };
    };

    const before = await head();
    if (!before || before.tail - before.snapshot < MIN_TAIL_BYTES) {
      checkpoint = undefined;
      await releaseReplay();
      retryMs = FIRST_RETRY_MS;
      return;
    }
    if (deferred() || !canCheck()) return;

    // After a failed PUT, reuse the captured checkpoint when it still covers
    // the backlog. Another writer can make it obsolete during the retry delay.
    if (
      !checkpoint ||
      checkpoint.position - before.snapshot < MIN_TAIL_BYTES ||
      before.tail - checkpoint.position >= MIN_TAIL_BYTES
    ) {
      checkpoint = undefined;
      replay ??= createReplay();
      try {
        checkpoint = await replay.capture(before.snapshotOffset, headers);
      } catch (error) {
        // Only fully applied responses can advance the retry cursor.
        if (replay?.needsNewSnapshot) await releaseReplay();
        retryMs = Math.max(retryMs, INCOMPLETE_REPLAY_RETRY_MS);
        throw error;
      }
      await releaseReplay();
    }
    if (!checkpoint || !canCheck()) return;
    const latest = await head();
    if (!latest || !canCheck()) return;
    if (
      checkpoint.position > latest.tail ||
      checkpoint.position - latest.snapshot < MIN_TAIL_BYTES
    ) {
      checkpoint = undefined;
      retryMs = FIRST_RETRY_MS;
      return;
    }

    // Send the replay's boundary, regardless of appends after it.
    await putSnapshotWithProgress({
      url: `${streamUrl}/snapshot/${encodeURIComponent(checkpoint.offset)}`,
      token,
      bytes: checkpoint.bytes,
      signal,
    });
    checkpoint = undefined;
    retryMs = FIRST_RETRY_MS;
    defer(MIN_HEAL_INTERVAL_MS);
  };

  const schedule = (ms: number) => {
    clearTimeout(timer);
    if (!signal.aborted) timer = setTimeout(() => void check(), ms + Math.random() * 2500);
  };
  const check = async () => {
    running = true;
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
    } catch (error) {
      if (signal.aborted) return;
      console.warn('Workspace meta snapshot maintenance failed', error);
      nextMs = retryMs;
      defer(retryMs);
      retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
    } finally {
      running = false;
      schedule(nextMs);
      if (signal.aborted) await releaseReplay();
    }
  };
  const onVisible = () => {
    if (document.visibilityState === 'visible' && !running) schedule(0);
  };

  document.addEventListener('visibilitychange', onVisible);
  schedule(INITIAL_DELAY_MS);
  return () => {
    lifetime.abort();
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', onVisible);
    if (!running) void releaseReplay();
  };
}
