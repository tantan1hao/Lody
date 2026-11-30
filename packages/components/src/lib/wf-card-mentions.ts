import type { SessionId, SessionMeta, WfCardMeta } from '@lody/shared';

const WF_CARD_ID_REGEX = /\b([a-z][a-z0-9]{1,15}-\d{4}(?:-[a-z0-9]+)+)\b/gi;
const ROLE_ORDER = ['执行', '分块', '验收', '写手', '写卡', '工程师'] as const;

export type WfCardTone = 'run' | 'wait' | 'warn' | 'bad' | 'ok' | 'off';

export type ResolvedWfCardRelatedSession = {
  sessionId: SessionId;
  role?: string;
  label?: string;
  status?: string;
  tone: WfCardTone;
  isArchived: boolean;
};

export type ResolvedWfCardMention = {
  cardId: string;
  wf: WfCardMeta;
  tone: WfCardTone;
  primarySessionId: SessionId | null;
  noSession: boolean;
  relatedSessions: ResolvedWfCardRelatedSession[];
};

function normalizeTone(tone: string | undefined): WfCardTone {
  return tone === 'run' ||
    tone === 'wait' ||
    tone === 'warn' ||
    tone === 'bad' ||
    tone === 'ok'
    ? tone
    : 'off';
}

function getRoleRank(role: string | undefined): number {
  const clean = role ?? '';
  const idx = ROLE_ORDER.findIndex((prefix) => clean.startsWith(prefix));
  return idx < 0 ? ROLE_ORDER.length : idx;
}

function getSessionTimestamp(session: SessionMeta): number {
  const wfTs =
    typeof session.wf?.updatedAt === 'number'
      ? session.wf.updatedAt * 1000
      : typeof session.wf?.startedAt === 'number'
        ? session.wf.startedAt * 1000
        : 0;
  const lastMsg =
    typeof session.lastMessageAt === 'number' ? session.lastMessageAt : 0;
  const created =
    typeof session.createdAt === 'string' ? Date.parse(session.createdAt) || 0 : 0;
  return Math.max(wfTs, lastMsg, created);
}

/**
 * Extracts valid `wf` card IDs (e.g. `agentcpm-1126-01`, `duo-1126-01-rv3`,
 * `duo-1125-06-demo-rv3`) from assistant message text while naturally ignoring
 * pure-numeric ISO dates like `2026-11-26`. Preserves order and deduplicates.
 */
export function extractWfCardIdsFromText(text: string, limit = 6): string[] {
  if (!text || limit <= 0) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const match of text.matchAll(WF_CARD_ID_REGEX)) {
    const raw = match[1];
    if (!raw) continue;
    const key = raw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(key);
    if (result.length >= limit) break;
  }
  return result;
}

/**
 * Strictly resolves mentioned `wf` card IDs against known Lody sessions
 * (active and archived) and machine board metadata so arbitrary non-card strings
 * never trigger false-positive cards.
 */
export function resolveMentionedWfCards({
  cardIds,
  sessions,
  boardCards,
}: {
  cardIds: readonly string[];
  sessions: readonly SessionMeta[];
  boardCards?: readonly WfCardMeta[];
}): ResolvedWfCardMention[] {
  if (cardIds.length === 0) return [];

  const sessionsByCard = new Map<string, Array<{ session: SessionMeta; wf: WfCardMeta }>>();
  for (const session of sessions) {
    const wf = session.wf;
    if (!wf || typeof wf !== 'object' || typeof wf.card !== 'string') continue;
    const key = wf.card.trim().toLowerCase();
    if (!key) continue;
    const list = sessionsByCard.get(key) ?? [];
    list.push({ session, wf });
    sessionsByCard.set(key, list);
  }

  const boardCardMap = new Map<string, WfCardMeta>();
  for (const card of boardCards ?? []) {
    if (!card || typeof card.card !== 'string') continue;
    const key = card.card.trim().toLowerCase();
    if (!key || boardCardMap.has(key)) continue;
    boardCardMap.set(key, card);
  }

  const resolved: ResolvedWfCardMention[] = [];
  for (const rawId of cardIds) {
    const key = rawId.trim().toLowerCase();
    if (!key) continue;

    const matchedSessions = sessionsByCard.get(key);
    const boardWf = boardCardMap.get(key);

    if (matchedSessions && matchedSessions.length > 0) {
      const sorted = [...matchedSessions].sort((a, b) => {
        const archivedDiff = Number(Boolean(a.session.isArchived)) - Number(Boolean(b.session.isArchived));
        if (archivedDiff !== 0) return archivedDiff;
        const roleDiff = getRoleRank(a.wf.role) - getRoleRank(b.wf.role);
        if (roleDiff !== 0) return roleDiff;
        return getSessionTimestamp(b.session) - getSessionTimestamp(a.session);
      });

      const primary = sorted[0]!;
      resolved.push({
        cardId: primary.wf.card,
        wf: primary.wf,
        tone: normalizeTone(primary.wf.tone),
        primarySessionId: primary.session.id,
        noSession: false,
        relatedSessions: sorted.map(({ session, wf }) => ({
          sessionId: session.id,
          role: wf.role,
          label: wf.label ?? wf.status,
          status: wf.status,
          tone: normalizeTone(wf.tone),
          isArchived: Boolean(session.isArchived),
        })),
      });
      continue;
    }

    if (boardWf) {
      resolved.push({
        cardId: boardWf.card,
        wf: boardWf,
        tone: normalizeTone(boardWf.tone),
        primarySessionId: null,
        noSession: true,
        relatedSessions: [],
      });
    }
  }

  return resolved;
}
