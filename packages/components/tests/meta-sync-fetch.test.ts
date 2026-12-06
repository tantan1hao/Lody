import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMetaSyncFetch } from '../src/providers/meta-sync-fetch';

const bootstrap = 'https://control.example/ds/lody/workspace%3Ameta/bootstrap';
const catchup = 'https://control.example/ds/lody/workspace%3Ameta?offset=stored-checkpoint';
const idleMs = 120_000;

function setup() {
  let source: ReadableStreamDefaultController<Uint8Array> | undefined;
  let upstreamSignal: AbortSignal | null | undefined;
  const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
    upstreamSignal = init?.signal;
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          source = controller;
          upstreamSignal?.addEventListener(
            'abort',
            () => controller.error(upstreamSignal?.reason),
            { once: true }
          );
        },
      })
    );
  });
  const onBytes = vi.fn();
  const download = createMetaSyncFetch({ idleMs, onBytes, fetch });
  return {
    download,
    fetch,
    onBytes,
    send(bytes: number[]) {
      source?.enqueue(Uint8Array.from(bytes));
    },
    end() {
      source?.close();
    },
    signal: () => upstreamSignal,
  };
}

describe('workspace metadata download', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('delivers all bytes in order across the former overall time limit', async () => {
    const fixture = setup();
    const response = await fixture.download(bootstrap);
    const body = response.arrayBuffer();
    await vi.advanceTimersByTimeAsync(80_000);
    fixture.send([1, 2]);
    await vi.advanceTimersByTimeAsync(80_000);
    fixture.send([3]);
    await vi.advanceTimersByTimeAsync(80_000);
    fixture.send([4, 5, 6]);
    fixture.end();
    expect(new Uint8Array(await body)).toEqual(Uint8Array.of(1, 2, 3, 4, 5, 6));
    expect(fixture.onBytes.mock.calls).toEqual([[2], [1], [3]]);
    await vi.advanceTimersByTimeAsync(idleMs);
    expect(fixture.signal()?.aborted).toBe(false);
  });

  it('aborts only the stalled request and permits a new read at the same checkpoint', async () => {
    const fixture = setup();
    const response = await fixture.download(catchup);
    const result = response.arrayBuffer();
    const rejected = expect(result).rejects.toThrow(/download stalled/);
    fixture.send([1, 2]);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(idleMs - 1);
    expect(fixture.signal()?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(fixture.signal()?.aborted).toBe(true);
    expect(fixture.onBytes.mock.calls).toEqual([[2], [-2]]);

    const retry = await fixture.download(catchup);
    fixture.send([1, 2, 3]);
    fixture.end();
    expect(new Uint8Array(await retry.arrayBuffer())).toEqual(Uint8Array.of(1, 2, 3));
    expect(fixture.fetch.mock.calls.map(([url]) => url)).toEqual([catchup, catchup]);
  });

  it('stops on cancellation and leaves live reads to the Streams transport', async () => {
    const fixture = setup();
    const owner = new AbortController();
    const response = await fixture.download(bootstrap, { signal: owner.signal });
    const result = response.arrayBuffer();
    const closed = new Error('workspace closed');
    const rejected = expect(result).rejects.toBe(closed);
    owner.abort(closed);
    await rejected;
    expect(vi.getTimerCount()).toBe(0);

    const live = await fixture.download(catchup + '&live=sse', { signal: owner.signal });
    expect(fixture.signal()).toBe(owner.signal);
    await live.body?.cancel();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('interrupted multipart bootstrap', () => {
  const responseHeaders = {
    'Content-Type': 'multipart/mixed; boundary="fixture"',
    'Stream-Snapshot-Offset': 'snapshot-offset-from-server',
    'Stream-Next-Offset': 'tail-offset-from-server',
    'Stream-Up-To-Date': 'true',
  };
  const prefix = '--fixture\r\nContent-Type: application/octet-stream\r\n\r\nsnapshot-payload';
  const boundary = '\r\n--fixture';
  const encode = (value: string) => new TextEncoder().encode(value);

  it('reuses a complete snapshot with its own server offset on the next bootstrap', async () => {
    let source: ReadableStreamDefaultController<Uint8Array> | undefined;
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              source = controller;
            },
          }),
          { headers: responseHeaders }
        )
    );
    const download = createMetaSyncFetch({ idleMs, onBytes: vi.fn(), fetch });
    const response = await download(bootstrap);
    const reader = response.body?.getReader();
    assert.ok(reader);
    for (const chunk of [
      prefix + '\r\n--fi',
      'xture\r\nContent-Type: application/octet-stream\r\n\r\npartial-update',
    ]) {
      const next = reader.read();
      source?.enqueue(encode(chunk));
      await next;
    }
    source?.error(new TypeError('connection reset'));
    await expect(reader.read()).rejects.toThrow('connection reset');

    const replay = await download(bootstrap);
    expect(await replay.text()).toBe(prefix + boundary + '--\r\n');
    expect(replay.headers.get('Stream-Next-Offset')).toBe('snapshot-offset-from-server');
    expect(replay.headers.get('Stream-Up-To-Date')).toBe('false');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('starts a fresh bootstrap if the snapshot part was incomplete', async () => {
    let source: ReadableStreamDefaultController<Uint8Array> | undefined;
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              source = controller;
            },
          }),
          { headers: responseHeaders }
        )
    );
    const download = createMetaSyncFetch({ idleMs, onBytes: vi.fn(), fetch });
    const response = await download(bootstrap);
    const reader = response.body?.getReader();
    assert.ok(reader);
    const next = reader.read();
    source?.enqueue(encode(prefix + '\r\n--fixture'));
    await next;
    source?.error(new TypeError('connection reset'));
    await expect(reader.read()).rejects.toThrow('connection reset');

    const retry = await download(bootstrap);
    await retry.body?.cancel();
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
