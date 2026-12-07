import { Duration, Effect, Fiber, TestClock, TestContext } from 'effect';
import { createStore } from 'jotai';
import { describe, expect, it, vi } from 'vitest';
import {
  browserOnlineAtom,
  dataSaverAtom,
  deriveLodyConnectionUiState,
  lodyConnectionProbeEffectAtom,
  lodyConnectionProbeUrlAtom,
  lodyControlConnectionStateAtom,
} from '../src/atoms/control-connection';
import {
  computeLocalReconnectDelayMs,
  waitForLocalReconnectDelayEffect,
} from '../src/providers/create-workspace-runtime';
import { resolveWorkspaceControlConnectionState } from '../src/providers/control-connection-state';

describe('deriveLodyConnectionUiState', () => {
  it('treats a synced runtime as online', () => {
    expect(
      deriveLodyConnectionUiState({
        state: 'online',
        runtimeInitializing: false,
        browserOnline: true,
      })
    ).toBe('online');
  });

  it('keeps startup in loading before initial sync completes', () => {
    expect(
      deriveLodyConnectionUiState({
        state: 'syncing',
        runtimeInitializing: true,
        browserOnline: true,
      })
    ).toBe('loading');
  });

  it('surfaces reconnecting once a previously-synced runtime drops', () => {
    expect(
      deriveLodyConnectionUiState({
        state: 'reconnecting',
        runtimeInitializing: false,
        browserOnline: true,
      })
    ).toBe('reconnecting');
  });

  it('prioritizes browser offline over reconnecting UI', () => {
    expect(
      deriveLodyConnectionUiState({
        state: 'reconnecting',
        runtimeInitializing: false,
        browserOnline: false,
      })
    ).toBe('offline');
  });

  it('shows loading when idle and browser is online (token not yet set)', () => {
    expect(
      deriveLodyConnectionUiState({
        state: 'idle',
        runtimeInitializing: false,
        browserOnline: true,
      })
    ).toBe('loading');
  });

  it('shows loading when idle during runtime initialization', () => {
    expect(
      deriveLodyConnectionUiState({
        state: 'idle',
        runtimeInitializing: true,
        browserOnline: true,
      })
    ).toBe('loading');
  });

  it('shows offline when idle and browser is offline', () => {
    expect(
      deriveLodyConnectionUiState({
        state: 'idle',
        runtimeInitializing: false,
        browserOnline: false,
      })
    ).toBe('offline');
  });

  it('shows offline when runtime reports local offline', () => {
    expect(
      deriveLodyConnectionUiState({
        state: 'offline',
        runtimeInitializing: false,
        browserOnline: true,
      })
    ).toBe('offline');
  });
});

it('classifies probes from live timing when the shared buffer has no entries', async () => {
  vi.useFakeTimers();
  const endpoint = 'https://fixture.invalid/probe';
  const queueMs = 2_000;
  let wireMs: number | undefined = 100;
  let report:
    | ((entry: { name: string; requestStart: number; responseEnd: number }) => void)
    | undefined;

  class ProbeObserver {
    static supportedEntryTypes = ['resource'];

    constructor(callback: (list: { getEntries: () => unknown[] }) => void) {
      report = (entry) => callback({ getEntries: () => [entry] });
    }

    observe() {}

    disconnect() {
      report = undefined;
    }
  }

  vi.stubGlobal('PerformanceObserver', ProbeObserver);
  vi.stubGlobal('performance', {
    now: () => Date.now(),
    getEntriesByName: () => [],
  });
  vi.stubGlobal('fetch', async (url: string) => {
    const wire = wireMs;
    const queue = wire === undefined ? 0 : queueMs;
    const requestStart = Date.now() + queue;
    await new Promise((resolve) => setTimeout(resolve, queue + (wire ?? 100)));
    if (wire !== undefined) report?.({ name: url, requestStart, responseEnd: Date.now() });
    return new Response('ok');
  });

  const store = createStore();
  store.set(browserOnlineAtom, true);
  store.set(lodyControlConnectionStateAtom, 'online');
  store.set(lodyConnectionProbeUrlAtom, endpoint);
  const dispose = store.sub(lodyConnectionProbeEffectAtom, () => {});
  try {
    await vi.advanceTimersByTimeAsync(10_300);
    expect(store.get(dataSaverAtom)).toBe(false);

    wireMs = 1_700;
    await vi.advanceTimersByTimeAsync(11_400);
    expect(store.get(dataSaverAtom)).toBe(false);
    await vi.advanceTimersByTimeAsync(5_700);
    expect(store.get(dataSaverAtom)).toBe(true);

    wireMs = 100;
    await vi.advanceTimersByTimeAsync(8_200);
    expect(store.get(dataSaverAtom)).toBe(true);
    await vi.advanceTimersByTimeAsync(4_100);
    expect(store.get(dataSaverAtom)).toBe(false);

    wireMs = undefined;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(store.get(dataSaverAtom)).toBe(false);
  } finally {
    dispose();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it.each(['redacted', 'missing'])(
  'classifies completed probes by total time when timing is %s',
  async (timing) => {
    vi.useFakeTimers();
    vi.stubGlobal('performance', { now: () => Date.now() });
    let report: ((name: string) => void) | undefined;
    let duration = 1_475;
    class ProbeObserver {
      static supportedEntryTypes = ['resource'];

      constructor(callback: (list: { getEntries: () => unknown[] }) => void) {
        report = (name) =>
          callback({
            getEntries: () => [{ name, requestStart: 0, responseEnd: Date.now() }],
          });
      }

      observe() {}

      disconnect() {
        report = undefined;
      }
    }

    vi.stubGlobal('PerformanceObserver', ProbeObserver);
    vi.stubGlobal('fetch', async (url: string) => {
      await new Promise((resolve) => setTimeout(resolve, duration));
      if (timing === 'redacted') report?.(url);
      return new Response('ok');
    });

    const store = createStore();
    store.set(browserOnlineAtom, true);
    store.set(lodyControlConnectionStateAtom, 'online');
    store.set(lodyConnectionProbeUrlAtom, 'https://fixture.invalid/probe');
    const dispose = store.sub(lodyConnectionProbeEffectAtom, () => {});
    try {
      await vi.advanceTimersByTimeAsync(10_000);
      expect(store.get(dataSaverAtom)).toBe(false);

      duration = 1_700;
      await vi.advanceTimersByTimeAsync(5_900);
      expect(store.get(dataSaverAtom)).toBe(false);
      await vi.advanceTimersByTimeAsync(3_700);
      expect(store.get(dataSaverAtom)).toBe(true);
    } finally {
      dispose();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  }
);

describe('computeLocalReconnectDelayMs', () => {
  it('uses exponential backoff with jitter', () => {
    expect(computeLocalReconnectDelayMs(0, () => 0.5)).toBe(1000);
    expect(computeLocalReconnectDelayMs(1, () => 0.5)).toBe(2000);
    expect(computeLocalReconnectDelayMs(2, () => 0)).toBe(3200);
    expect(computeLocalReconnectDelayMs(2, () => 1)).toBe(4800);
  });

  it('caps delay at 30 seconds after jitter', () => {
    expect(computeLocalReconnectDelayMs(20, () => 1)).toBe(30000);
  });

  it('waits for the computed backoff delay with TestClock', async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(
          waitForLocalReconnectDelayEffect({ attempt: 2, random: () => 0.5 })
        );

        yield* TestClock.adjust(Duration.millis(4_000));

        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestContext.TestContext))
    );

    expect(result).toBe(4000);
  });
});

describe('resolveWorkspaceControlConnectionState', () => {
  it('reports local browser offline before reconnecting', () => {
    expect(
      resolveWorkspaceControlConnectionState({
        hasAuthToken: true,
        browserOnline: false,
        transportAttached: true,
        metaSyncState: 'reconnecting',
        initialMetaSyncCompleted: true,
        initialMetaSyncFailed: false,
      })
    ).toBe('offline');
  });

  it('keeps the workspace online while the meta room is synced', () => {
    expect(
      resolveWorkspaceControlConnectionState({
        hasAuthToken: true,
        browserOnline: true,
        transportAttached: true,
        metaSyncState: 'synced',
        initialMetaSyncCompleted: true,
        initialMetaSyncFailed: false,
      })
    ).toBe('online');
  });

  it('reports reconnecting when the synced meta room drops after initial sync', () => {
    expect(
      resolveWorkspaceControlConnectionState({
        hasAuthToken: true,
        browserOnline: true,
        transportAttached: true,
        metaSyncState: 'reconnecting',
        initialMetaSyncCompleted: true,
        initialMetaSyncFailed: false,
      })
    ).toBe('reconnecting');
  });

  it('reports syncing while the meta room is joined but initial sync is pending', () => {
    expect(
      resolveWorkspaceControlConnectionState({
        hasAuthToken: true,
        browserOnline: true,
        transportAttached: true,
        metaSyncState: 'syncing',
        initialMetaSyncCompleted: false,
        initialMetaSyncFailed: false,
      })
    ).toBe('syncing');
  });

  it('reports reconnecting when initial meta sync fails before the room joins', () => {
    expect(
      resolveWorkspaceControlConnectionState({
        hasAuthToken: true,
        browserOnline: true,
        transportAttached: true,
        metaSyncState: 'connecting',
        initialMetaSyncCompleted: false,
        initialMetaSyncFailed: true,
      })
    ).toBe('reconnecting');
  });

  it('reports reconnecting when the meta room is terminally dead after having synced', () => {
    expect(
      resolveWorkspaceControlConnectionState({
        hasAuthToken: true,
        browserOnline: true,
        transportAttached: true,
        metaSyncState: 'disconnected',
        initialMetaSyncCompleted: true,
        initialMetaSyncFailed: false,
      })
    ).toBe('reconnecting');
  });

  it('reports connecting while the fresh meta room is still joining', () => {
    expect(
      resolveWorkspaceControlConnectionState({
        hasAuthToken: true,
        browserOnline: true,
        transportAttached: true,
        metaSyncState: 'connecting',
        initialMetaSyncCompleted: false,
        initialMetaSyncFailed: false,
      })
    ).toBe('connecting');
  });
});
