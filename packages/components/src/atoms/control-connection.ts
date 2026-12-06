import { atom } from 'jotai';
import { atomEffect } from 'jotai-effect';

export type LodyControlConnectionState =
  | 'idle'
  | 'connecting'
  | 'syncing'
  | 'online'
  | 'reconnecting'
  | 'offline'
  | 'error';

export type LodyConnectionUiState = 'online' | 'loading' | 'offline' | 'reconnecting';

export const lodyControlConnectionStateAtom = atom<LodyControlConnectionState>('idle');

/** Immediate workspace metadata readiness, including brief reconnects. */
export const workspaceMetaReadyAtom = atom<boolean | null>(null);

export const workspaceMetaSyncBytesAtom = atom(0);

/**
 * Atom that tracks the browser's network status.
 * This provides a more immediate signal for offline detection than WebSocket state.
 *
 * Initial value is read from navigator.onLine. The RuntimeProvider updates this atom
 * when browser online/offline events fire.
 */
const getInitialOnlineState = () => {
  if (typeof navigator === 'undefined') return true;
  return navigator.onLine;
};
export const browserOnlineAtom = atom<boolean>(getInitialOnlineState());

/**
 * Whether the workspace runtime is still initializing locally.
 * This includes:
 * - Waiting for workspaceId (from cache or server)
 * - Creating the workspace runtime (IndexedDB / Loro repo)
 *
 * Goes false as soon as the local runtime is ready, independent of WebSocket
 * connection state (tracked by lodyControlConnectionStateAtom).
 */
export const runtimeInitializingAtom = atom<boolean>(true);

export const deriveLodyConnectionUiState = (args: {
  state: LodyControlConnectionState;
  runtimeInitializing?: boolean;
  browserOnline: boolean;
}): LodyConnectionUiState => {
  const { state, browserOnline } = args;

  if (state === 'online') return 'online';

  if (!browserOnline || state === 'offline') return 'offline';

  if (state === 'connecting' || state === 'syncing') return 'loading';

  if (state === 'reconnecting') return 'reconnecting';

  // 'idle' means connection hasn't been attempted yet (e.g. token not set).
  // With browser online, this is a transient startup state — show 'loading',
  // not 'offline'. True offline is caught by the !browserOnline check above.
  if (state === 'idle') return 'loading';

  return 'offline';
};

export const lodyConnectionUiStateAtom = atom<LodyConnectionUiState>((get) =>
  deriveLodyConnectionUiState({
    state: get(lodyControlConnectionStateAtom),
    runtimeInitializing: get(runtimeInitializingAtom),
    browserOnline: get(browserOnlineAtom),
  })
);

export const lodyConnectionProbeUrlAtom = atom<string | null>(null);
const slowNetworkAtom = atom(false);

export const dataSaverAtom = atom(
  (get) =>
    get(browserOnlineAtom) && get(lodyConnectionUiStateAtom) === 'online' && get(slowNetworkAtom)
);

const PROBE_INTERVAL_MS = 2_000;
const PROBE_TIMEOUT_MS = 8_000;
// Give the observer task a short window after the response body finishes.
const PROBE_TIMING_GRACE_MS = 50;
const SLOW_ROUND_TRIP_MS = 1_500;
const REQUIRED_SAMPLES = 3;

function roundTripExcludingQueue(entry: PerformanceEntry): number | null {
  if (
    !('requestStart' in entry) ||
    !('responseEnd' in entry) ||
    typeof entry.requestStart !== 'number' ||
    typeof entry.responseEnd !== 'number' ||
    entry.requestStart <= 0 ||
    entry.responseEnd < entry.requestStart
  ) {
    return null;
  }
  return entry.responseEnd - entry.requestStart;
}

export const lodyConnectionProbeEffectAtom = atomEffect((get, set) => {
  const url = get(lodyConnectionProbeUrlAtom);
  const online = get(browserOnlineAtom);
  set(slowNetworkAtom, false);
  if (!url || !online) return;

  const lifetime = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let consecutiveSlow = 0;
  let consecutiveNormal = 0;

  async function probe(endpoint: string) {
    const request = new AbortController();
    const cancel = () => request.abort();
    lifetime.signal.addEventListener('abort', cancel, { once: true });
    const timeout = setTimeout(cancel, PROBE_TIMEOUT_MS);
    const started = performance.now();
    let completedAt: number | undefined;
    let timingObserver: PerformanceObserver | undefined;
    let timingTimeout: ReturnType<typeof setTimeout> | undefined;
    let reportTiming: (roundTrip: number | null) => void = () => {};
    try {
      // Each URL identifies this fetch in the browser's resource timings.
      const probeUrl = new URL(endpoint, globalThis.location?.href);
      probeUrl.searchParams.set('lodyProbe', `${Date.now()}-${Math.random()}`);
      let timing: Promise<number | null> | undefined;
      if (
        typeof PerformanceObserver === 'function' &&
        PerformanceObserver.supportedEntryTypes?.includes('resource') !== false
      ) {
        // Live observer delivery continues when the shared Resource Timing buffer is full.
        timing = new Promise((resolve) => {
          reportTiming = resolve;
        });
        request.signal.addEventListener('abort', () => reportTiming(null), { once: true });
        timingObserver = new PerformanceObserver((list) => {
          const entry = list.getEntries().find((entry) => entry.name === probeUrl.href);
          if (entry) reportTiming(roundTripExcludingQueue(entry));
        });
        timingObserver.observe({ entryTypes: ['resource'] });
      }

      const response = await fetch(probeUrl.href, {
        cache: 'no-store',
        redirect: 'error',
        signal: request.signal,
      });
      await response.arrayBuffer();
      completedAt = performance.now();
      clearTimeout(timeout);
      if (request.signal.aborted) return;
      if (!response.ok) {
        consecutiveSlow = 0;
        consecutiveNormal = 0;
        return;
      }
      if (timing) {
        timingTimeout = setTimeout(() => reportTiming(null), PROBE_TIMING_GRACE_MS);
      }
      const wireTime = await timing;
      if (request.signal.aborted) {
        consecutiveSlow = 0;
        consecutiveNormal = 0;
        return;
      }
      const roundTrip = wireTime ?? completedAt - started;
      const slow = roundTrip > SLOW_ROUND_TRIP_MS;
      consecutiveSlow = slow ? consecutiveSlow + 1 : 0;
      consecutiveNormal = slow ? 0 : consecutiveNormal + 1;
      if (consecutiveSlow === REQUIRED_SAMPLES) set(slowNetworkAtom, true);
      if (consecutiveNormal === REQUIRED_SAMPLES) set(slowNetworkAtom, false);
    } catch {
      consecutiveSlow = 0;
      consecutiveNormal = 0;
      // Connection failures are handled by the existing connection state.
    } finally {
      timingObserver?.disconnect();
      clearTimeout(timingTimeout);
      clearTimeout(timeout);
      lifetime.signal.removeEventListener('abort', cancel);
      if (!lifetime.signal.aborted) {
        const wait = completedAt === undefined ? 0 : performance.now() - completedAt;
        timer = setTimeout(() => void probe(endpoint), Math.max(0, PROBE_INTERVAL_MS - wait));
      }
    }
  }

  void probe(url);
  return () => {
    clearTimeout(timer);
    lifetime.abort();
  };
});
