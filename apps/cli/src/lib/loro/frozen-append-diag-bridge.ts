import type { WorkspaceId } from '@lody/shared';

import type { MachineFlockSyncCoordinator } from './machine-flock-sync-coordinator';

/**
 * Routes the raw streams-crdt "frozen local append" diagnostic to the Machine
 * Flock sync coordinator that owns the doc.
 *
 * The wedge sentence only survives on the library's own diagnostic output:
 * LoroRepo sanitizes the failure to 'Streams sync failed: internal_error'
 * before a syncOnce() caller can inspect it, so the coordinator's own error
 * paths never see it. doc.ts already intercepts console.error for
 * '[streams-crdt]' diagnostics; this bridge turns the matching payload into a
 * coordinator callback without making that interception async or fallible.
 */

/** The identifying sentence of the streams-crdt frozen-append wedge. */
export const FROZEN_APPEND_SENTINEL = 'local append must be finalized before';

export type FrozenAppendDiagDetail = {
  readonly docId: string;
  readonly errorText: string;
};

/** Decode the Flock doc id from a '/ds/<bucket>/<encoded-doc-id>' Streams URL. */
export function flockDocIdFromStreamsUrl(streamUrl: string): string | null {
  try {
    const { pathname } = new URL(streamUrl);
    const segments = pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1];
    if (typeof last !== 'string' || last.length === 0) return null;
    const docId = decodeURIComponent(last);
    return docId.includes(':mf:') ? docId : null;
  } catch {
    return null;
  }
}

/**
 * Match a streams-crdt diagnostic payload against the frozen-append wedge.
 * The room-level logger sends one object: { streamUrl, code, error }.
 */
export function extractFrozenAppendDiagDetail(detail: unknown): FrozenAppendDiagDetail | null {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return null;
  const record = detail as { streamUrl?: unknown; error?: unknown };
  const errorText = typeof record.error === 'string' ? record.error : '';
  if (!errorText.includes(FROZEN_APPEND_SENTINEL)) return null;
  const streamUrl = typeof record.streamUrl === 'string' ? record.streamUrl : '';
  const docId = flockDocIdFromStreamsUrl(streamUrl);
  if (!docId) return null;
  return { docId, errorText };
}

export type FrozenAppendDiagNotifier = {
  /** Never throws; safe to call from the console.error passthrough. */
  notify(detail: unknown): void;
  register(workspaceId: WorkspaceId, coordinator: MachineFlockSyncCoordinator): void;
  unregister(workspaceId: WorkspaceId, coordinator: MachineFlockSyncCoordinator): void;
};

export function createFrozenAppendDiagNotifier(): FrozenAppendDiagNotifier {
  const byWorkspace = new Map<string, MachineFlockSyncCoordinator>();
  return {
    notify(detail: unknown): void {
      try {
        const parsed = extractFrozenAppendDiagDetail(detail);
        if (!parsed) return;
        const workspaceId = parsed.docId.slice(0, parsed.docId.lastIndexOf(':mf:'));
        const coordinator = byWorkspace.get(workspaceId);
        if (!coordinator) return;
        void coordinator.notifyFrozenAppendDetected(parsed.docId, parsed.errorText);
      } catch {
        // Diagnostics must never break the console.error passthrough.
      }
    },
    register(workspaceId, coordinator): void {
      byWorkspace.set(workspaceId, coordinator);
    },
    unregister(workspaceId, coordinator): void {
      if (byWorkspace.get(workspaceId) === coordinator) {
        byWorkspace.delete(workspaceId);
      }
    },
  };
}
