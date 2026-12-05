import type { WfCardMeta } from './schema';

/**
 * One wf run the way result.json records it. `finished` is unix seconds.
 * A review round is `accept: "review"` or an id ending in `-rv` / `-rvN`.
 * The parent id is `of` when present, otherwise the id with that suffix removed.
 */
export type WfRunResult = {
  id: string;
  status?: string;
  accept?: string;
  of?: string;
  kind?: string;
  title?: string;
  project?: string;
  updatedAt?: number;
  finished?: number;
  started?: number;
};

export type WfCcRulingTable = Readonly<Record<string, string | null | undefined>>;

const REVIEW_SUFFIX = /-rv(\d*)$/i;

/** Only the first line counts. A later line that says 判通过 does not. Null is unreadable. */
export function wfRulingGrantsPass(text: string | null | undefined): boolean {
  if (typeof text !== 'string') return false;
  return (text.split(/\r?\n/, 1)[0] ?? '').includes('判通过');
}

function reviewRound(card: string): number {
  const match = card.match(REVIEW_SUFFIX);
  if (!match) return 0;
  return Number(match[1] || 1);
}

function isReviewRun(run: { id?: string; card?: string; of?: string; kind?: string; accept?: string }): boolean {
  const id = run.card || run.id || '';
  return Boolean(
    run.of ||
      run.accept === 'review' ||
      run.kind === 'review' ||
      run.kind === '验收' ||
      REVIEW_SUFFIX.test(id)
  );
}

function toneFor(status: string, granted: boolean): WfCardMeta['tone'] {
  if (granted || status === 'pass') return 'ok';
  if (status === 'running') return 'run';
  if (status === 'fail' || status === 'review_fail' || status === 'timeout' || status === 'error') return 'bad';
  if (status === 'stopped') return 'off';
  return undefined;
}

function updatedAtOf(run: WfRunResult): number | undefined {
  if (typeof run.updatedAt === 'number') return run.updatedAt;
  if (typeof run.finished === 'number') return Math.floor(run.finished);
  if (typeof run.started === 'number') return Math.floor(run.started);
  return undefined;
}

function projectRun(run: WfRunResult, ruling: string | null | undefined): WfCardMeta {
  const review = isReviewRun(run);
  const parent = run.of || (review ? run.id.replace(REVIEW_SUFFIX, '') : '');
  const granted = review && wfRulingGrantsPass(ruling);
  const status = granted ? 'pass' : (run.status ?? '');
  return {
    v: 2,
    card: run.id,
    kind: review ? '验收' : '实施',
    of: parent && parent !== run.id ? parent : undefined,
    status,
    tone: toneFor(status, granted),
    label: granted ? '验收通过' : undefined,
    title: run.title,
    project: run.project,
    updatedAt: updatedAtOf(run),
  };
}

function applyRuling(card: WfCardMeta, ruling: string | null | undefined): WfCardMeta {
  if (!isReviewRun(card) || !wfRulingGrantsPass(ruling)) return card;
  if (card.status === 'pass' && card.tone === 'ok') return card;
  return { ...card, status: 'pass', tone: 'ok', label: '验收通过' };
}

function attachVerdicts(cards: readonly WfCardMeta[]): WfCardMeta[] {
  const latest = new Map<string, WfCardMeta>();
  for (const card of cards) {
    if (!card.of) continue;
    const prior = latest.get(card.of);
    if (!prior || reviewRound(card.card) >= reviewRound(prior.card)) latest.set(card.of, card);
  }
  return cards.map((card) => {
    const verdict = latest.get(card.card);
    return verdict ? { ...card, verdictCard: verdict.card } : card;
  });
}

function rulingOf(table: WfCcRulingTable | undefined, card: string): string | null | undefined {
  if (!table || !Object.prototype.hasOwnProperty.call(table, card)) return undefined;
  return table[card];
}

/** Turn result.json runs into the sidebar card list, including every `-rvN` round. */
export function projectWfRunsForSidebar(
  runs: readonly WfRunResult[],
  rulings?: WfCcRulingTable
): WfCardMeta[] {
  const cards: WfCardMeta[] = [];
  for (const run of runs) {
    if (!run || typeof run.id !== 'string' || !run.id) continue;
    cards.push(projectRun(run, rulingOf(rulings, run.id)));
  }
  return attachVerdicts(cards);
}

function asCard(value: unknown): WfCardMeta | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const card = (value as { card?: unknown }).card;
  if (typeof card !== 'string' || !card) return undefined;
  return value as WfCardMeta;
}

function asRun(value: unknown): WfRunResult | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const id = (value as { id?: unknown }).id;
  if (typeof id !== 'string' || !id) return undefined;
  return value as WfRunResult;
}

/**
 * Board cards already synced, plus result.json `runs` that were missing from the board.
 * A ruling is applied here so later grouping only sees the projected status.
 */
export function projectWfBoardCards(board: {
  cards?: readonly unknown[];
  runs?: readonly unknown[];
  ccRulings?: WfCcRulingTable;
}): WfCardMeta[] {
  const rulings = board.ccRulings;
  const byId = new Map<string, WfCardMeta>();
  for (const entry of board.cards ?? []) {
    const card = asCard(entry);
    if (!card) continue;
    byId.set(card.card, applyRuling(card, rulingOf(rulings, card.card)));
  }
  for (const entry of board.runs ?? []) {
    const run = asRun(entry);
    if (!run) continue;
    byId.set(run.id, projectRun(run, rulingOf(rulings, run.id)));
  }
  return attachVerdicts([...byId.values()]);
}

export function projectSidebarWfInput<T extends { wf?: WfCardMeta }>(input: {
  sessions: readonly T[];
  board: readonly WfCardMeta[];
  rulings?: WfCcRulingTable;
}): { sessions: T[]; board: WfCardMeta[] } {
  const rulings = input.rulings;
  return {
    sessions: input.sessions.map((session) => {
      const wf = session.wf;
      if (!wf?.card) return session;
      const next = applyRuling(wf, rulingOf(rulings, wf.card));
      return next === wf ? session : { ...session, wf: next };
    }),
    board: input.board.map((card) => applyRuling(card, rulingOf(rulings, card.card))),
  };
}
