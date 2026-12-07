// @vitest-environment jsdom

import { createServer } from 'node:http';
import { once } from 'node:events';
import { Provider, createStore } from 'jotai';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import {
  browserOnlineAtom,
  lodyControlConnectionStateAtom,
  lodyConnectionProbeUrlAtom,
} from '../src/atoms/control-connection';
import { SlowNetworkBanner } from '../src/components/slow-network-banner';
import { initI18n } from '../src/i18n';

it('shows data saver after three slow HTTP round trips, recovers, and yields to offline', async () => {
  await initI18n('en');
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing local HTTP port');

  // Node’s observer reports real HTTP timing, outside this test’s fake clock.
  vi.stubGlobal('PerformanceObserver', undefined);
  vi.useFakeTimers({ toFake: ['performance'] });
  const container = document.createElement('div');
  const root = createRoot(container);
  const store = createStore();
  store.set(lodyConnectionProbeUrlAtom, `http://127.0.0.1:${address.port}/probe`);
  store.set(lodyControlConnectionStateAtom, 'online');
  const banner = () => container.querySelector('[role="status"]')?.textContent;
  const label = 'Slow network · Data saver on';

  let pending = once(server, 'request');
  async function roundTrip(ms: number) {
    const [, response] = await pending;
    pending = once(server, 'request');
    await act(async () => {
      vi.advanceTimersByTime(ms);
      response.end('ok');
      // The next request is sent only after the previous response completes.
      await pending;
    });
  }

  const previousActEnvironment = Reflect.get(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await act(() =>
      root.render(
        <Provider store={store}>
          <SlowNetworkBanner />
        </Provider>
      )
    );
    await roundTrip(2_000);
    await roundTrip(2_000);
    expect(banner()).toBeUndefined();
    await roundTrip(2_000);
    expect(banner()).toBe(label);

    await roundTrip(100);
    await roundTrip(100);
    expect(banner()).toBe(label);
    await roundTrip(100);
    expect(banner()).toBeUndefined();

    await roundTrip(2_000);
    await roundTrip(2_000);
    await roundTrip(2_000);
    expect(banner()).toBe(label);
    await act(() => store.set(browserOnlineAtom, false));
    expect(banner()).toBeUndefined();
  } finally {
    await act(() => root.unmount());
    Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', previousActEnvironment);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 30_000);
