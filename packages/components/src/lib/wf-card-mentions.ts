import type { SessionId, SessionMeta, WfCardMeta } from '@lody/shared';

import { collectAssistantMarkdownCardText } from './assistant-markdown.ts';

const WF_CARD_ID_REGEX = /\b([a-z][a-z0-9]{1,15}-\d{4}(?:-[a-z0-9]+)+)\b/gi;
const CARD_ID_BEFORE = /[/.\:\\0-9a-z]/i;
const CARD_ID_AFTER = /[./0-9a-z]/i;

function hasCardIdBoundary(text: string, start: number, end: number): boolean {
  const before = start > 0 ? text[start - 1] : '';
  const after = end < text.length ? text[end] : '';
  if (before && CARD_ID_BEFORE.test(before)) return false;
  if (after && CARD_ID_AFTER.test(after)) return false;
  return true;
}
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
  return tone === 'run' || tone === 'wait' || tone === 'warn' || tone === 'bad' || tone === 'ok'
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
  const lastMsg = typeof session.lastMessageAt === 'number' ? session.lastMessageAt : 0;
  const created = typeof session.createdAt === 'string' ? Date.parse(session.createdAt) || 0 : 0;
  return Math.max(wfTs, lastMsg, created);
}

/**
 * Extracts valid `wf` card IDs (e.g. `agentcpm-1126-01`, `duo-1126-01-rv3`,
 * `duo-1125-06-demo-rv3`) from assistant message text while naturally ignoring
 * pure-numeric ISO dates like `2026-11-26`. The scan uses the same remark tree
 * as assistant markdown: only plain text and inline code. Fenced and indented
 * code, link addresses, and image addresses are skipped. Preserves order and
 * deduplicates.
 */
export function extractWfCardIdsFromText(text: string, limit = 6): string[] {
  if (!text || limit <= 0) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of collectAssistantMarkdownCardText(text)) {
    WF_CARD_ID_REGEX.lastIndex = 0;
    for (const match of part.matchAll(WF_CARD_ID_REGEX)) {
      const raw = match[1];
      if (!raw || match.index === undefined) continue;
      const idStart = match.index + match[0].indexOf(raw);
      const idEnd = idStart + raw.length;
      if (!hasCardIdBoundary(part, idStart, idEnd)) continue;
      const key = raw.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(key);
      if (result.length >= limit) return result;
    }
  }
  return result;
}

type KnownWfCard = Pick<WfCardMeta, 'card' | 'status' | 'label'>;

function predecessorStillOpen(
  after: readonly string[] | undefined,
  knownCards: readonly KnownWfCard[] | undefined
): boolean {
  if (!after?.length || !knownCards?.length) return false;
  const byId = new Map<string, KnownWfCard>();
  for (const card of knownCards) {
    const key = card.card?.trim().toLowerCase();
    if (key) byId.set(key, card);
  }
  return after.some((id) => {
    const card = byId.get(id.trim().toLowerCase());
    if (!card) return false;
    const status = (card.status ?? '').trim().toLowerCase();
    const label = card.label ?? '';
    if (
      label.includes('验收中') ||
      label.includes('在跑') ||
      label.includes('排队') ||
      label.includes('等前置')
    ) {
      return true;
    }
    return (
      status === 'running' ||
      status === 'queued' ||
      status === 'waiting' ||
      status === 'frozen' ||
      status === 'needs_input' ||
      status === 'blocked'
    );
  });
}

function runningMinutes(
  wf: Pick<WfCardMeta, 'startedAt' | 'durationSec'>,
  nowMs: number
): number | null {
  if (typeof wf.startedAt === 'number' && Number.isFinite(wf.startedAt) && wf.startedAt > 0) {
    const startMs = wf.startedAt >= 1e12 ? wf.startedAt : wf.startedAt * 1000;
    const elapsed = nowMs - startMs;
    if (!Number.isFinite(elapsed) || elapsed < 0) return null;
    return Math.floor(elapsed / 60_000);
  }
  if (
    typeof wf.durationSec === 'number' &&
    Number.isFinite(wf.durationSec) &&
    wf.durationSec >= 0
  ) {
    return Math.floor(wf.durationSec / 60);
  }
  return null;
}

/**
 * One short sentence beside a card status.
 * Supervisor data has no queue rank, so `waiting` / `queued` says 「等空位」.
 * 「等前置卡」 is only used when a known predecessor is still unfinished.
 * Elapsed minutes come from `startedAt`.
 * 「自测通过·验收中」 is the supervisor label while an independent review runs.
 */
export function describeWfCardStatusNote(
  wf: Pick<WfCardMeta, 'label' | 'status' | 'startedAt' | 'durationSec' | 'after' | 'verdictCard'>,
  nowMs: number = Date.now(),
  knownCards?: readonly KnownWfCard[]
): string | null {
  const label = wf.label ?? '';
  const status = wf.status ?? '';
  const statusKey = status.trim().toLowerCase();
  if (label.includes('没过') || status.includes('没过')) return '验收没过，等返修';
  if (
    label.includes('等验收') ||
    status.includes('等验收') ||
    label.includes('验收中') ||
    status.includes('验收中')
  ) {
    return '做完了，在独立验收';
  }
  const waitingForSlot =
    statusKey === 'waiting' ||
    statusKey === 'queued' ||
    label.includes('排队') ||
    status.includes('排队') ||
    label.includes('等前置') ||
    status.includes('等前置');
  if (waitingForSlot) {
    return predecessorStillOpen(wf.after, knownCards) ? '等前置卡' : '等空位';
  }
  if (label.includes('在跑') || status.includes('在跑') || statusKey === 'running') {
    const minutes = runningMinutes(wf, nowMs);
    return minutes == null ? null : `已跑 ${minutes} 分钟`;
  }
  return null;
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
        const archivedDiff =
          Number(Boolean(a.session.isArchived)) - Number(Boolean(b.session.isArchived));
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
