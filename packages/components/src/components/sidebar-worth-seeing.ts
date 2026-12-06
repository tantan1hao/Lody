import type { SessionId, SessionMeta, WfCardMeta } from '@lody/shared';
import { selectAtom } from 'jotai/utils';
import { sessionMetaCacheAtom } from '@/atoms/doc-meta';
import { findWfOwnerSession } from './jiangong/talk-to-owner';

type SidebarSession = Pick<SessionMeta, 'id' | 'title' | 'wf' | 'lastMessageAt' | 'createdAt'> & {
  directory?: string;
};

type ReviewStatus = 'running' | 'passed' | 'incomplete' | 'failed' | 'pending';
type TaskRow = {
  sessionId: string;
  title: string;
  round: number;
  reviewStatus: ReviewStatus;
  reportSessionId?: string;
  ownerSessionId?: string | null;
};

const SIDEBAR_WF_FIELDS = [
  'card',
  'project',
  'kind',
  'role',
  'status',
  'tone',
  'rounds',
  'title',
  'of',
  'from',
  'unverified',
  'autoFix',
  'reviewFixes',
  'verdictCard',
  'updatedAt',
] satisfies readonly (keyof WfCardMeta)[];

export const sidebarWorkflowMetaAtom = selectAtom(
  sessionMetaCacheAtom,
  (cache, previous: Map<SessionId, WfCardMeta> | undefined) => {
    const next = new Map<SessionId, WfCardMeta>();
    let changed = !previous;
    for (const session of Object.values(cache)) {
      if (!session.wf || session.isArchived || session.parentSessionId) continue;
      const wf = session.wf;
      const prior = previous?.get(session.id);
      if (prior && SIDEBAR_WF_FIELDS.every((key) => prior[key] === wf[key])) {
        next.set(session.id, prior);
      } else {
        next.set(session.id, wf);
        changed = true;
      }
    }
    return !changed && previous?.size === next.size ? previous : next;
  }
);

type SidebarUnreadSession = Pick<
  SessionMeta,
  'lastMessageAt' | 'lastReadAt' | 'lastComposerSendAt'
>;

export function hasSidebarUnread(
  session: SidebarUnreadSession,
  { isWorkflowCard = false, attentionAt }: { isWorkflowCard?: boolean; attentionAt?: number } = {}
): boolean {
  const readAt = session.lastReadAt ?? 0;
  if (attentionAt !== undefined && attentionAt > readAt) return true;
  const messageAt = session.lastMessageAt ?? 0;
  if (!Number.isFinite(messageAt) || messageAt <= readAt) return false;
  if (!isWorkflowCard) return messageAt > 0;
  const sentAt = session.lastComposerSendAt;
  return typeof sentAt === 'number' && Number.isFinite(sentAt) && messageAt > sentAt;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const REVIEW_SUFFIX = /-rv(\d*)$/i;
const CARD_IN_TITLE = /\s+·\s+([\w-]+-\d{4}-[\w-]+)\s*$/;
const STATUS_PREFIX = /^([✓✗!▶])[^｜]*｜/;
const ACTION_STATUS = new Set(['needs_input', 'blocked', 'escalated', 'retry_exhausted', 'frozen']);
const FAILED_STATUS = new Set(['fail', 'review_fail', 'error', 'timeout', 'bad_accept']);

function titleTone(title: string | undefined): WfCardMeta['tone'] {
  const prefix = title?.match(STATUS_PREFIX)?.[1];
  if (prefix === '✓') return 'ok';
  if (prefix === '▶') return 'run';
  if (prefix === '✗') return 'bad';
  if (prefix === '!') return /没验全|验收不全/.test(title ?? '') ? 'warn' : 'wait';
}

function cardTone(wf: WfCardMeta): WfCardMeta['tone'] {
  if (ACTION_STATUS.has(wf.status ?? '')) return 'wait';
  if (wf.autoFix === 'done') return 'run';
  if (wf.unverified) return 'warn';
  if (wf.tone) return wf.tone;
  if (wf.status === 'running') return 'run';
  if (wf.status === 'pass') return 'ok';
  if (FAILED_STATUS.has(wf.status ?? '')) return 'bad';
  if (wf.status) return 'off';
}

function reviewStatus(wf: WfCardMeta | undefined): ReviewStatus {
  if (wf?.autoFix === 'done') return wf.unverified ? 'incomplete' : 'failed';
  switch (wf && cardTone(wf)) {
    case 'run':
      return 'running';
    case 'ok':
      return 'passed';
    case 'warn':
      return 'incomplete';
    case 'bad':
      return 'failed';
    default:
      return 'pending';
  }
}

function isInternal(wf: WfCardMeta, directory: string | undefined): boolean {
  return (
    wf.project?.trim().toLowerCase() === 'wf' ||
    /^wf-/i.test(wf.card) ||
    /-(?:test|allin|smoke)(?:-|$)/i.test(wf.card) ||
    /(?:^|\/)w[^/]*work(?:\/|$)/i.test(directory ?? '') ||
    /(?:^|-)w[^-]*work(?:-|$)/i.test(wf.card)
  );
}

function sessionTime(session: SidebarSession): number {
  return session.lastMessageAt ?? Date.parse(session.createdAt);
}

function implementationRank(session: SidebarSession): number {
  switch (session.wf?.role) {
    case '写手':
    case '写卡':
      return 2;
    case '工程师':
      return 0;
    default:
      return session.wf?.role?.startsWith('分块') ? 2 : 1;
  }
}

function reviewRound(card: string): number {
  return Number(card.match(REVIEW_SUFFIX)?.[1] || 1);
}

export type CcRulingTable =
  | ReadonlyMap<string, string | null>
  | Readonly<Record<string, string | null>>;

function isRulingMap(rulings: CcRulingTable): rulings is ReadonlyMap<string, string | null> {
  return rulings instanceof Map;
}

function rulingText(card: string | undefined, rulings: CcRulingTable | undefined): string | null | undefined {
  if (!card || !rulings) return undefined;
  if (isRulingMap(rulings)) return rulings.has(card) ? rulings.get(card) : undefined;
  return Object.prototype.hasOwnProperty.call(rulings, card) ? rulings[card] : undefined;
}

/** A readable ruling whose first line says 判通过 overrides the review status. Null means unreadable. */
function rulingGrantsPass(card: string | undefined, rulings: CcRulingTable | undefined): boolean {
  const text = rulingText(card, rulings);
  if (typeof text !== 'string') return false;
  return (text.split(/\r?\n/, 1)[0] ?? '').includes('判通过');
}

function isReviewCard(wf: WfCardMeta): boolean {
  return Boolean(wf.of || wf.kind === 'review' || wf.kind === '验收' || REVIEW_SUFFIX.test(wf.card));
}

function takenOverByLaterCard(card: string, implIds: readonly string[]): boolean {
  return implIds.some((other) => {
    if (other === card || !other.startsWith(card)) return false;
    return /^[A-Za-z]/.test(other.slice(card.length));
  });
}

export function groupSidebarWorthSeeing(
  sessions: readonly SidebarSession[],
  board: readonly WfCardMeta[],
  now: number,
  rulings?: CcRulingTable
) {
  const attention: TaskRow[] = [];
  const running: TaskRow[] = [];
  const delivered: TaskRow[] = [];
  const cards = new Map<string, WfCardMeta>();
  const sessionsByCard = new Map<string, SidebarSession[]>();

  for (const session of sessions) {
    const card = session.wf?.card || session.title?.match(CARD_IN_TITLE)?.[1];
    if (!card) continue;
    const imported = session.wf;
    const wf: WfCardMeta = {
      ...imported,
      card,
      tone: (imported && cardTone(imported)) ?? titleTone(session.title),
      updatedAt: imported?.updatedAt || sessionTime(session) / 1000,
    };
    const prior = cards.get(card);
    if (!prior || (wf.updatedAt ?? 0) >= (prior.updatedAt ?? 0)) cards.set(card, wf);
    const cardSessions = sessionsByCard.get(card);
    if (cardSessions) cardSessions.push(session);
    else sessionsByCard.set(card, [session]);
  }

  const boardCards = new Map<string, WfCardMeta>();
  for (const wf of board) {
    if (!wf?.card) continue;
    const prior = boardCards.get(wf.card);
    if (!prior || (wf.updatedAt ?? 0) >= (prior.updatedAt ?? 0)) boardCards.set(wf.card, wf);
  }
  for (const [card, wf] of boardCards) {
    const prior = cards.get(card);
    const tone = cardTone(wf);
    cards.set(card, { ...prior, ...wf, tone: tone ?? prior?.tone });
  }

  const superseded = new Set<string>();
  const reviews = new Map<string, WfCardMeta>();
  for (const wf of cards.values()) {
    if (wf.from && wf.from !== wf.card) superseded.add(wf.from);
    const parent = wf.of || (REVIEW_SUFFIX.test(wf.card) ? wf.card.replace(REVIEW_SUFFIX, '') : '');
    if (!parent || parent === wf.card) continue;
    const old = reviews.get(parent);
    const namedVerdict = cards.get(parent)?.verdictCard;
    const round = reviewRound(wf.card);
    if (
      !old ||
      round > reviewRound(old.card) ||
      (round === reviewRound(old.card) &&
        (wf.card === namedVerdict ||
          (old.card !== namedVerdict && (wf.updatedAt ?? 0) >= (old.updatedAt ?? 0))))
    )
      reviews.set(parent, wf);
  }

  const implIds = [...cards.values()].filter((wf) => !isReviewCard(wf)).map((wf) => wf.card);
  for (const wf of cards.values()) {
    if (isReviewCard(wf)) continue;
    if (wf.status !== 'stopped' && wf.status !== 'error') continue;
    if (takenOverByLaterCard(wf.card, implIds)) superseded.add(wf.card);
  }

  const visibleIds = new Set<string>();
  const ordered = [...cards.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  for (const wf of ordered) {
    if (wf.of || wf.kind === 'review' || wf.kind === '验收' || REVIEW_SUFFIX.test(wf.card))
      continue;
    if (superseded.has(wf.card)) continue;
    const candidates = sessionsByCard.get(wf.card);
    if (!candidates?.length || candidates.some(({ directory }) => isInternal(wf, directory)))
      continue;
    const [session] = candidates.sort(
      (a, b) => implementationRank(a) - implementationRank(b) || sessionTime(b) - sessionTime(a)
    );
    if (!session) continue;
    const review = reviews.get(wf.card) ?? (wf.verdictCard ? cards.get(wf.verdictCard) : undefined);
    const tone = cardTone(wf);
    const verdict = reviewStatus(review ?? (wf.verdictCard ? wf : undefined));
    const reviewTone = review && cardTone(review);
    const reviewIsCurrent = tone !== 'run' || (review?.updatedAt ?? 0) >= (wf.updatedAt ?? 0);
    const currentReview = reviewIsCurrent ? review : undefined;
    let currentVerdict = reviewIsCurrent ? verdict : 'pending';
    const rulingCard = currentReview?.card ?? (reviewIsCurrent ? wf.verdictCard : undefined);
    if (rulingGrantsPass(rulingCard, rulings)) currentVerdict = 'passed';
    const passed = currentVerdict === 'passed' || (!currentReview && tone === 'ok');
    const finishedAt = (currentReview?.updatedAt ?? wf.updatedAt ?? 0) * 1000;
    const recent = finishedAt > 0 && now - finishedAt < DAY_MS;
    const needsAction =
      currentVerdict !== 'passed' &&
      (tone === 'wait' ||
        reviewTone === 'wait' ||
        (recent && (currentReview ? cardTone(currentReview) : tone) === 'bad'));
    const awaitingReview =
      currentVerdict === 'incomplete' ||
      currentVerdict === 'running' ||
      (currentReview && currentVerdict === 'pending' && currentReview.status !== 'stopped');
    const group = needsAction
      ? attention
      : tone === 'run' || (recent && awaitingReview)
        ? running
        : passed && recent
          ? delivered
          : undefined;
    if (!group) continue;

    const reviewSessions = currentReview ? sessionsByCard.get(currentReview.card) : undefined;
    const ownerCards = [
      {
        card: wf.card,
        main: { wf },
        running: wf.status ? wf.status === 'running' : tone === 'run',
        updatedAt: wf.updatedAt ?? 0,
        sessionIds: candidates.map(({ id }) => id),
      },
    ];
    if (currentReview && reviewSessions?.length) {
      ownerCards.push({
        card: currentReview.card,
        main: { wf: { ...currentReview, of: wf.card } },
        running: currentVerdict === 'running',
        updatedAt: currentReview.updatedAt ?? 0,
        sessionIds: reviewSessions.map(({ id }) => id),
      });
    }
    visibleIds.add(session.id);
    group.push({
      sessionId: session.id,
      title:
        wf.title?.trim() ||
        session.title?.replace(STATUS_PREFIX, '').replace(CARD_IN_TITLE, '').trim() ||
        wf.card,
      round: Math.max(
        1,
        wf.rounds ?? 0,
        (wf.reviewFixes ?? 0) + 1,
        currentReview ? reviewRound(currentReview.card) : 1
      ),
      reviewStatus: currentVerdict,
      reportSessionId: group === delivered ? (reviewSessions?.[0]?.id ?? session.id) : undefined,
      ownerSessionId: group === attention ? undefined : (findWfOwnerSession(ownerCards) ?? null),
    });
  }

  return {
    attention,
    running,
    delivered,
    other: sessions.filter((session) => !visibleIds.has(session.id)).map((session) => session.id),
    hasWorkflowSessions: sessionsByCard.size > 0,
  };
}
