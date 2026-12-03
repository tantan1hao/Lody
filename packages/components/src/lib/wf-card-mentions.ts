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

function fenceBody(line: string): string {
  return line.replace(/^(?:[ \t]{0,3}>[ \t]?)*/, '');
}

function blankFencedCode(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of lines) {
    const body = fenceBody(line);
    if (fence === null) {
      const open = /^[ \t]{0,3}(```+|~~~+)(.*)$/.exec(body);
      if (open) {
        const marker = open[1]!;
        const rest = open[2] ?? '';
        const closeAt = rest.lastIndexOf(marker);
        if (closeAt >= 0 && rest.slice(closeAt + marker.length).trim() === '') {
          out.push(' '.repeat(line.length));
          continue;
        }
        fence = marker;
        out.push(' '.repeat(line.length));
        continue;
      }
      out.push(line);
      continue;
    }
    out.push(' '.repeat(line.length));
    if (new RegExp(`^[ \\t]{0,3}${fence}[ \\t]*$`).test(body)) fence = null;
  }
  return out.join('\n');
}

function isPathOrUrlContext(text: string, start: number, end: number): boolean {
  let from = start;
  let to = end;
  while (from > 0 && !/\s/.test(text[from - 1]!)) from -= 1;
  while (to < text.length && !/\s/.test(text[to]!)) to += 1;
  const token = text.slice(from, to);
  const core = token.replace(/^[\s`'"(<\[]+|[\s`'").,;:!?<>\]]+$/g, '');
  if (/[\\/]/.test(core)) return true;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(core)) return true;
  if (/^www\./i.test(core)) return true;
  return false;
}

/**
 * Extracts valid `wf` card IDs (e.g. `agentcpm-1126-01`, `duo-1126-01-rv3`,
 * `duo-1125-06-demo-rv3`) from assistant message text while naturally ignoring
 * pure-numeric ISO dates like `2026-11-26`. Bare ids and backtick-wrapped ids
 * both count. Ids inside fenced code, URLs, or file paths do not. Preserves
 * order and deduplicates.
 */
export function extractWfCardIdsFromText(text: string, limit = 6): string[] {
  if (!text || limit <= 0) return [];
  const scannable = blankFencedCode(text);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const match of scannable.matchAll(WF_CARD_ID_REGEX)) {
    const raw = match[1];
    if (!raw || match.index === undefined) continue;
    const idStart = match.index + match[0].indexOf(raw);
    const idEnd = idStart + raw.length;
    if (isPathOrUrlContext(text, idStart, idEnd)) continue;
    const key = raw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(key);
    if (result.length >= limit) break;
  }
  return result;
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
  if (typeof wf.durationSec === 'number' && Number.isFinite(wf.durationSec) && wf.durationSec >= 0) {
    return Math.floor(wf.durationSec / 60);
  }
  return null;
}

/**
 * One short sentence beside a card status.
 * `after` lists predecessor cards, not a queue position, so a queued card
 * with no queue position says 「等空位」. Elapsed minutes come from `startedAt`.
 * 「自测通过·验收中」 is the supervisor label while an independent review runs.
 */
export function describeWfCardStatusNote(
  wf: Pick<WfCardMeta, 'label' | 'status' | 'startedAt' | 'durationSec' | 'after' | 'verdictCard'>,
  nowMs: number = Date.now()
): string | null {
  const label = wf.label ?? '';
  const status = wf.status ?? '';
  if (label.includes('没过') || status.includes('没过')) return '验收没过，等返修';
  if (
    label.includes('等验收') ||
    status.includes('等验收') ||
    label.includes('验收中') ||
    status.includes('验收中')
  ) {
    return '做完了，在独立验收';
  }
  if (label.includes('排队') || status.includes('排队') || status === 'queued') {
    return '等空位';
  }
  if (label.includes('在跑') || status.includes('在跑') || /^running$/i.test(status)) {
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
