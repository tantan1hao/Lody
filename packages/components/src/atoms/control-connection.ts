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
// Once the bar is already up, a probe stuck behind the session page's
// long-lived streams must not hold the bar for a full 8s timeout. Three of
// those shorter waits still fit inside the 10s recovery budget.
const RECOVERY_PROBE_TIMEOUT_MS = 1_500;
const SLOW_ROUND_TRIP_MS = 1_500;
const REQUIRED_SAMPLES = 3;

function recentFastTransfer(now: number): boolean {
  if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') {
    return false;
  }
  const entries = performance.getEntriesByType('resource');
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!entry || !('responseEnd' in entry) || !('transferSize' in entry)) continue;
    const responseEnd = entry.responseEnd;
    const transferSize = entry.transferSize;
    if (typeof responseEnd !== 'number' || typeof transferSize !== 'number') continue;
    if (now - responseEnd > PROBE_INTERVAL_MS) continue;
    if (entry.duration <= 0 || entry.duration >= SLOW_ROUND_TRIP_MS) continue;
    if (transferSize > 0) return true;
  }
  return false;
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
  let slowLatched = false;

  function noteSample(slow: boolean) {
    consecutiveSlow = slow ? consecutiveSlow + 1 : 0;
    consecutiveNormal = slow ? 0 : consecutiveNormal + 1;
    if (consecutiveSlow === REQUIRED_SAMPLES) {
      slowLatched = true;
      set(slowNetworkAtom, true);
    }
    if (consecutiveNormal === REQUIRED_SAMPLES) {
      slowLatched = false;
      set(slowNetworkAtom, false);
    }
  }

  async function probe(endpoint: string) {
    const request = new AbortController();
    const cancel = () => request.abort();
    lifetime.signal.addEventListener('abort', cancel, { once: true });
    const timeout = setTimeout(cancel, slowLatched ? RECOVERY_PROBE_TIMEOUT_MS : PROBE_TIMEOUT_MS);
    const started = performance.now();
    try {
      const response = await fetch(endpoint, {
        cache: 'no-store',
        redirect: 'error',
        signal: request.signal,
      });
      await response.arrayBuffer();
      if (request.signal.aborted || lifetime.signal.aborted) return;
      if (!response.ok) {
        consecutiveSlow = 0;
        consecutiveNormal = 0;
        return;
      }
      noteSample(performance.now() - started > SLOW_ROUND_TRIP_MS);
    } catch {
      if (lifetime.signal.aborted) return;
      // A probe that never gets a connection on the session page is not
      // evidence the link is still slow. Three fast transfers elsewhere
      // clear the bar, same sample count as a fast probe.
      if (slowLatched && recentFastTransfer(performance.now())) {
        noteSample(false);
      } else {
        consecutiveSlow = 0;
        consecutiveNormal = 0;
      }
    } finally {
      clearTimeout(timeout);
      lifetime.signal.removeEventListener('abort', cancel);
      if (!lifetime.signal.aborted) {
        timer = setTimeout(() => void probe(endpoint), PROBE_INTERVAL_MS);
      }
    }
  }

  void probe(url);
  return () => {
    clearTimeout(timer);
    lifetime.abort();
  };
});
