import { captureMetaBootstrapCheckpoint } from './meta-bootstrap-checkpoint';

type MetaSyncFetchOptions = {
  idleMs: number;
  onBytes: (delta: number) => void;
  fetch?: typeof fetch;
};

export function createMetaSyncFetch({
  idleMs,
  onBytes,
  fetch: fetchImpl = globalThis.fetch.bind(globalThis),
}: MetaSyncFetchOptions) {
  let checkpoint:
    | {
        url: string;
        response: Response;
        bytes: number;
      }
    | undefined;
  return async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const isBootstrap = url.pathname.endsWith('/bootstrap');
    const isFiniteRead =
      (init?.method ?? 'GET') === 'GET' &&
      (isBootstrap || (url.searchParams.has('offset') && !url.searchParams.has('live')));
    if (!isFiniteRead) return fetchImpl(input, init);
    init?.signal?.throwIfAborted();

    if (checkpoint?.url === input) {
      const saved = checkpoint;
      checkpoint = undefined;
      onBytes(saved.bytes);
      return saved.response;
    }

    const idle = new AbortController();
    // The Streams client classifies TypeError as a retryable network failure.
    const timeout = new TypeError(`Workspace metadata download stalled for ${idleMs}ms`);
    const signal = init?.signal ? AbortSignal.any([init.signal, idle.signal]) : idle.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => idle.abort(timeout), idleMs);
    };

    arm();
    try {
      const response = await fetchImpl(input, { ...init, signal });
      if (!response.body) {
        clearTimeout(timer);
        return response;
      }

      const reader = response.body.getReader();
      const bootstrap =
        isBootstrap && response.ok ? captureMetaBootstrapCheckpoint(response.headers) : undefined;
      let received = 0;
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const chunk = await reader.read();
            if (cancelled) return;
            if (chunk.done) {
              clearTimeout(timer);
              reader.releaseLock();
              controller.close();
              return;
            }
            if (chunk.value.byteLength > 0) {
              arm();
              if (response.ok) {
                bootstrap?.add(chunk.value);
                received += chunk.value.byteLength;
                onBytes(chunk.value.byteLength);
              }
            }
            controller.enqueue(chunk.value);
          } catch (error) {
            if (cancelled) return;
            clearTimeout(timer);
            reader.releaseLock();
            if (received > 0) onBytes(-received);
            if (!init?.signal?.aborted) {
              const saved = bootstrap?.finish();
              if (saved) checkpoint = { url: input, ...saved };
            }
            controller.error(idle.signal.aborted ? timeout : error);
          }
        },
        cancel(reason) {
          cancelled = true;
          clearTimeout(timer);
          return reader.cancel(reason).finally(() => reader.releaseLock());
        },
      });
      return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } catch (error) {
      clearTimeout(timer);
      throw idle.signal.aborted ? timeout : error;
    }
  };
}
