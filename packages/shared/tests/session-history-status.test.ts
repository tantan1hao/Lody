import { describe, expect, it } from 'vitest';
import {
  getLegacyReadForSessionHistoryStatus,
  isSessionHistoryDelivered,
  isSessionHistoryPendingForDispatch,
} from '../src/schema';

describe('pending_apply session history status', () => {
  const entry = { role: 'user' as const, status: 'pending_apply' as const, read: false };

  it('is not delivered while waiting for steer acknowledgement', () => {
    expect(isSessionHistoryDelivered(entry)).toBe(false);
    expect(getLegacyReadForSessionHistoryStatus('pending_apply')).toBe(false);
  });

  it('is not eligible for ordinary queued dispatch', () => {
    expect(isSessionHistoryPendingForDispatch(entry)).toBe(false);
  });
});

describe('delivery compatibility without an ACP receipt', () => {
  it.each(['handled', 'failed', 'canceled'] as const)('retains the legacy receipt for %s', (status) => {
    const entry = { role: 'user' as const, status };
    expect(isSessionHistoryDelivered(entry)).toBe(true);
    expect(isSessionHistoryDelivered({ ...entry, promptDelivery: 'not-sent' })).toBe(false);
  });

  it('keeps a deferred row out of ordinary dispatch and unacknowledged', () => {
    const entry = { role: 'user' as const, dispatchDeferred: true };
    expect(isSessionHistoryPendingForDispatch(entry)).toBe(false);
    expect(isSessionHistoryDelivered(entry)).toBe(false);
  });
});
