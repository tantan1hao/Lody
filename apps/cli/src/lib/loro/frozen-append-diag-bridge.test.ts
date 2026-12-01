import { describe, expect, it, vi } from 'vitest';

import {
  createFrozenAppendDiagNotifier,
  extractFrozenAppendDiagDetail,
  flockDocIdFromStreamsUrl,
} from './frozen-append-diag-bridge';

const STREAM_URL =
  'https://tan-lody-oss.tail979390.ts.net/ds/lody/lw_cfe31e7eb2974d5c9d9ea8165a52b618%3Amf%3A0a3b3543-8766-4f37-85c4-c22ab9d90df4';
const WEDGE = 'direct local append must be finalized before pending append';

describe('flockDocIdFromStreamsUrl', () => {
  it('decodes the URL-encoded Flock doc id from the last path segment', () => {
    expect(flockDocIdFromStreamsUrl(STREAM_URL)).toBe(
      'lw_cfe31e7eb2974d5c9d9ea8165a52b618:mf:0a3b3543-8766-4f37-85c4-c22ab9d90df4'
    );
  });

  it('rejects non-Flock streams and malformed URLs', () => {
    expect(
      flockDocIdFromStreamsUrl(
        'https://host/ds/lody/lw_cfe31e7eb2974d5c9d9ea8165a52b618%3As%3A9e6e5139-cf11-45a5-bc39-6a86943e2021'
      )
    ).toBeNull();
    expect(flockDocIdFromStreamsUrl('not a url')).toBeNull();
  });
});

describe('extractFrozenAppendDiagDetail', () => {
  it('matches only the frozen-append wedge sentence with a Flock stream', () => {
    expect(extractFrozenAppendDiagDetail({ streamUrl: STREAM_URL, error: WEDGE })).toEqual({
      docId: 'lw_cfe31e7eb2974d5c9d9ea8165a52b618:mf:0a3b3543-8766-4f37-85c4-c22ab9d90df4',
      errorText: WEDGE,
    });
  });

  it('ignores sanitized internal errors, other sentences, and missing fields', () => {
    expect(extractFrozenAppendDiagDetail({ streamUrl: STREAM_URL, error: 'internal' })).toBeNull();
    expect(extractFrozenAppendDiagDetail({ streamUrl: STREAM_URL })).toBeNull();
    expect(extractFrozenAppendDiagDetail({ error: WEDGE })).toBeNull();
    expect(extractFrozenAppendDiagDetail('direct local append must be finalized')).toBeNull();
    expect(extractFrozenAppendDiagDetail(null)).toBeNull();
  });
});

describe('createFrozenAppendDiagNotifier', () => {
  const makeCoordinator = () => ({
    notifyFrozenAppendDetected: vi.fn(async () => {}),
  });

  it('routes a matching diagnostic to the workspace that owns the doc', async () => {
    const notifier = createFrozenAppendDiagNotifier();
    const coordinator = makeCoordinator();
    notifier.register('lw_cfe31e7eb2974d5c9d9ea8165a52b618', coordinator as never);

    notifier.notify({ streamUrl: STREAM_URL, code: 'internal', error: WEDGE });

    await Promise.resolve();
    expect(coordinator.notifyFrozenAppendDetected).toHaveBeenCalledWith(
      'lw_cfe31e7eb2974d5c9d9ea8165a52b618:mf:0a3b3543-8766-4f37-85c4-c22ab9d90df4',
      WEDGE
    );
  });

  it('ignores diagnostics for unregistered workspaces and never throws', () => {
    const notifier = createFrozenAppendDiagNotifier();
    expect(() => notifier.notify({ streamUrl: STREAM_URL, error: WEDGE })).not.toThrow();
    expect(() => notifier.notify(undefined)).not.toThrow();
  });

  it('unregisters only the coordinator that registered', async () => {
    const notifier = createFrozenAppendDiagNotifier();
    const first = makeCoordinator();
    const second = makeCoordinator();
    notifier.register('lw_cfe31e7eb2974d5c9d9ea8165a52b618', first as never);
    notifier.register('lw_cfe31e7eb2974d5c9d9ea8165a52b618', second as never);
    notifier.unregister('lw_cfe31e7eb2974d5c9d9ea8165a52b618', first as never);

    notifier.notify({ streamUrl: STREAM_URL, error: WEDGE });
    await Promise.resolve();
    expect(second.notifyFrozenAppendDetected).toHaveBeenCalled();
    expect(first.notifyFrozenAppendDetected).not.toHaveBeenCalled();
  });
});
