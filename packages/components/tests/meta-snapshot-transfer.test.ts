import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  fetchWithSnapshotProgress,
  putSnapshotWithProgress,
} from '../src/providers/meta-snapshot-transfer';

const url = 'https://lody.example/ds/lody/test:meta';

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function simulateDownload() {
  let source!: ReadableStreamDefaultController<Uint8Array>;
  vi.stubGlobal('fetch', async (_url: string, { signal }: { signal: AbortSignal }) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller;
        signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
      },
    });
    return new Response(body);
  });
  return () => source;
}

it('drains a download that keeps making progress after the idle window', async () => {
  const source = simulateDownload();
  const response = await fetchWithSnapshotProgress(url, {});
  const body = response.arrayBuffer();
  await vi.advanceTimersByTimeAsync(20_000);
  source().enqueue(new Uint8Array([1]));
  await vi.advanceTimersByTimeAsync(20_000);
  source().enqueue(new Uint8Array([2]));
  source().close();
  expect(new Uint8Array(await body)).toEqual(new Uint8Array([1, 2]));
});

it('fails a download that stops delivering bytes', async () => {
  const source = simulateDownload();
  const response = await fetchWithSnapshotProgress(url, {});
  const rejected = expect(response.arrayBuffer()).rejects.toMatchObject({ name: 'TimeoutError' });
  await vi.advanceTimersByTimeAsync(20_000);
  source().enqueue(new Uint8Array([1]));
  await vi.advanceTimersByTimeAsync(29_999);
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  await rejected;
});

class Upload {
  static current: Upload;
  readonly upload: { onprogress?: (event: { loaded: number }) => void } = {};
  status = 204;
  onabort?: () => void;
  onload?: () => void;

  setRequestHeader() {}
  open() {}
  send() {
    Upload.current = this;
  }
  abort() {
    this.onabort?.();
  }
}

function uploadProgress(loaded: number) {
  Upload.current.upload.onprogress?.({ loaded });
}

function startUpload() {
  vi.stubGlobal('XMLHttpRequest', Upload);
  return putSnapshotWithProgress({
    url: url + '/snapshot/100',
    bytes: new Uint8Array(100),
    token: undefined,
    signal: new AbortController().signal,
  });
}

it('allows slow uploads and gives the server an idle window after the final byte', async () => {
  const uploaded = startUpload();
  await vi.advanceTimersByTimeAsync(20_000);
  uploadProgress(30);
  await vi.advanceTimersByTimeAsync(20_000);
  uploadProgress(100);
  await vi.advanceTimersByTimeAsync(20_000);
  Upload.current.onload?.();
  await expect(uploaded).resolves.toBeUndefined();
});

it('aborts a stalled upload when no new bytes have been sent', async () => {
  const rejected = expect(startUpload()).rejects.toMatchObject({ name: 'TimeoutError' });
  await vi.advanceTimersByTimeAsync(15_000);
  uploadProgress(30);
  await vi.advanceTimersByTimeAsync(20_000);
  uploadProgress(30);
  await vi.advanceTimersByTimeAsync(10_000);
  await rejected;
});
