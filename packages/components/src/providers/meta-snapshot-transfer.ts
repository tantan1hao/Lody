const TRANSFER_IDLE_MS = 30_000;

function watchTransferProgress() {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const stop = () => clearTimeout(timer);
  const progress = () => {
    stop();
    timer = setTimeout(() => {
      controller.abort(new DOMException('Meta snapshot transfer stalled', 'TimeoutError'));
    }, TRANSFER_IDLE_MS);
  };
  progress();
  return { signal: controller.signal, progress, stop };
}

export async function fetchWithSnapshotProgress(url: string, init: RequestInit): Promise<Response> {
  const watchdog = watchTransferProgress();
  const signal = init.signal ? AbortSignal.any([init.signal, watchdog.signal]) : watchdog.signal;
  try {
    const response = await fetch(url, { ...init, signal, cache: 'no-store', redirect: 'error' });
    if (!response.body) {
      watchdog.stop();
      return response;
    }

    watchdog.progress();
    const reader = response.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            watchdog.stop();
            controller.close();
          } else {
            if (chunk.value.byteLength) watchdog.progress();
            controller.enqueue(chunk.value);
          }
        } catch (error) {
          watchdog.stop();
          controller.error(error);
        }
      },
      cancel(reason) {
        watchdog.stop();
        return reader.cancel(reason);
      },
    });
    return new Response(body, response);
  } catch (error) {
    watchdog.stop();
    throw error;
  }
}

export async function putSnapshotWithProgress({
  url,
  token,
  bytes,
  signal,
}: {
  url: string;
  token: string | undefined;
  bytes: Uint8Array;
  signal: AbortSignal;
}): Promise<void> {
  signal.throwIfAborted();
  const watchdog = watchTransferProgress();
  const abortSignal = AbortSignal.any([signal, watchdog.signal]);
  const request = new XMLHttpRequest();
  const abort = () => request.abort();
  try {
    await new Promise<void>((resolve, reject) => {
      // Safari exposes upload progress on XHR for a binary request body.
      request.open('PUT', url);
      request.setRequestHeader('Content-Type', 'application/octet-stream');
      if (token) request.setRequestHeader('Authorization', `Bearer ${token}`);
      let uploaded = 0;
      request.upload.onprogress = ({ loaded }) => {
        if (loaded > uploaded) {
          uploaded = loaded;
          watchdog.progress();
        }
      };
      request.upload.onload = () => watchdog.progress();
      request.onload = () => {
        if (request.status >= 200 && request.status < 300) resolve();
        else reject(new Error(`meta snapshot PUT returned HTTP ${request.status}`));
      };
      request.onerror = () => reject(new Error('meta snapshot PUT failed'));
      request.onabort = () => reject(abortSignal.reason);
      abortSignal.addEventListener('abort', abort, { once: true });
      request.send(bytes.slice());
    });
  } finally {
    abortSignal.removeEventListener('abort', abort);
    watchdog.stop();
  }
}
