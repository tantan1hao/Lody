import { getIpcServices } from '@/lib/electron-ipc-client';
import type { WfCardDragPayload } from '@/lib/wf-card-drag';

export const JIANGONG_STANDALONE_QUERY_KEY = 'standalone';
export const JIANGONG_WINDOW_KEY = 'jiangong-panorama';
export const MAIN_BRAIN_CROSS_WINDOW_CARD_KEY = 'lody:main-brain-card-handoff';

type SerializedCrossWindowCardHandoff = {
  ts: number;
  nonce: string;
  payload: WfCardDragPayload;
};

export function buildJiangongPanoramaPath(workspaceSlug: string): string {
  const cleanSlug = workspaceSlug.trim();
  return `/${encodeURIComponent(cleanSlug)}/jiangong?${JIANGONG_STANDALONE_QUERY_KEY}=1`;
}

function isTruthyStandaloneValue(value: unknown): boolean {
  return value === '1' || value === 1 || value === true || value === 'true';
}

function parseQueryStandalone(searchLike: string | undefined): boolean {
  if (!searchLike) return false;
  const qIndex = searchLike.indexOf('?');
  const query = qIndex >= 0 ? searchLike.slice(qIndex + 1) : searchLike;
  if (!query) return false;
  const params = new URLSearchParams(query);
  return isTruthyStandaloneValue(params.get(JIANGONG_STANDALONE_QUERY_KEY));
}

export function isStandaloneJiangongSearch(search: unknown, href?: string): boolean {
  if (search && typeof search === 'object') {
    const val = (search as Record<string, unknown>)[JIANGONG_STANDALONE_QUERY_KEY];
    if (isTruthyStandaloneValue(val)) return true;
  }
  if (parseQueryStandalone(href)) return true;
  if (typeof window !== 'undefined') {
    if (parseQueryStandalone(window.location.search)) return true;
    if (parseQueryStandalone(window.location.hash)) return true;
  }
  return false;
}

export async function openJiangongPanoramaWindow(workspaceSlug: string): Promise<boolean> {
  const cleanSlug = workspaceSlug.trim();
  if (!cleanSlug) return false;

  const targetPath = buildJiangongPanoramaPath(cleanSlug);
  const ipc = getIpcServices();
  if (ipc?.app?.openAuxWindow) {
    try {
      const res = await ipc.app.openAuxWindow({
        path: targetPath,
        title: '监工全景图 — Lody',
        windowKey: JIANGONG_WINDOW_KEY,
      });
      if (res?.ok) return true;
    } catch {
      // Fallback to browser window.open below if IPC fails outside packaged window.
    }
  }

  if (typeof window !== 'undefined') {
    const url =
      window.location.protocol === 'file:'
        ? `${window.location.href.split('#')[0]}#${targetPath}`
        : `${window.location.origin}${targetPath}`;
    const opened = window.open(url, JIANGONG_WINDOW_KEY, 'width=1440,height=920');
    return Boolean(opened);
  }

  return false;
}

export function serializeCrossWindowMainBrainCard(payload: WfCardDragPayload): string {
  const normalized: WfCardDragPayload = {
    ...payload,
    cardId: payload.cardId.trim(),
  };
  const envelope: SerializedCrossWindowCardHandoff = {
    ts: Date.now(),
    nonce: Math.random().toString(36).slice(2, 10),
    payload: normalized,
  };
  return JSON.stringify(envelope);
}

export function parseCrossWindowMainBrainCard(raw: string | null): WfCardDragPayload | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SerializedCrossWindowCardHandoff> | null;
    const candidate = parsed?.payload;
    if (!candidate || typeof candidate.cardId !== 'string' || !candidate.cardId.trim()) {
      return null;
    }
    return {
      ...candidate,
      cardId: candidate.cardId.trim(),
    };
  } catch {
    return null;
  }
}

export function publishMainBrainCardToMainWindow(payload: WfCardDragPayload): void {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(
        MAIN_BRAIN_CROSS_WINDOW_CARD_KEY,
        serializeCrossWindowMainBrainCard(payload)
      );
    } catch {
      // Ignore storage quota / privacy mode failures.
    }
  }
  const ipc = getIpcServices();
  if (ipc?.app?.focusMainWindow) {
    void ipc.app.focusMainWindow();
  }
}
