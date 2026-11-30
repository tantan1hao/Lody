import { atom } from 'jotai';

/**
 * Dragging a `wf` card (from 监工看板, inline chat cards, or anywhere in Lody)
 * into the Main Brain button or chat composer.
 */
export const WF_CARD_DRAG_TYPE = 'application/x-lody-wf-card';

export type WfCardDragPayload = {
  cardId: string;
  title?: string;
  project?: string;
  status?: string;
  goal?: string;
  owner?: string;
  model?: string;
  blocker?: string;
  sessionId?: string | null;
};

type DragTypes = { types?: ArrayLike<string> | Iterable<string> };

let inFlightPayload: WfCardDragPayload | null = null;
const inFlightListeners = new Set<() => void>();
let dragEndBound = false;

function toTypeArray(dataTransfer: DragTypes | null | undefined): string[] {
  if (!dataTransfer?.types) return [];
  return Array.from(dataTransfer.types);
}

function notifyWfCardDragListeners(): void {
  for (const listener of inFlightListeners) {
    listener();
  }
}

function onWindowDragEnd(): void {
  clearWfCardDrag();
}

function bindWindowDragEnd(): void {
  if (dragEndBound || typeof window === 'undefined') return;
  dragEndBound = true;
  window.addEventListener('dragend', onWindowDragEnd, true);
}

function unbindWindowDragEnd(): void {
  if (!dragEndBound || typeof window === 'undefined') return;
  dragEndBound = false;
  window.removeEventListener('dragend', onWindowDragEnd, true);
}

function setInFlightWfCardDrag(next: WfCardDragPayload | null): void {
  if (
    inFlightPayload?.cardId === next?.cardId &&
    inFlightPayload?.sessionId === next?.sessionId
  ) {
    if (!inFlightPayload && !next) return;
  }
  inFlightPayload = next;
  notifyWfCardDragListeners();
}

export function getInFlightWfCardDrag(): WfCardDragPayload | null {
  return inFlightPayload;
}

export function subscribeWfCardDrag(listener: () => void): () => void {
  inFlightListeners.add(listener);
  return () => {
    inFlightListeners.delete(listener);
  };
}

export function clearWfCardDrag(): void {
  unbindWindowDragEnd();
  if (!inFlightPayload) return;
  inFlightPayload = null;
  notifyWfCardDragListeners();
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function truncateText(value: string, maxLen: number): string {
  const clean = collapseWhitespace(value);
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1))}…`;
}

/**
 * Formats a concise, low-token reference block (1–3 lines) for pasting/dropping
 * into a Lody chat composer without polluting model context.
 */
export function formatWfCardPromptReference(payload: WfCardDragPayload): string {
  const cardId = payload.cardId.trim();
  const titleClean = payload.title ? truncateText(payload.title, 72) : '';
  const metaParts = [payload.project, payload.status, titleClean]
    .map((part) => (part ? part.trim() : ''))
    .filter(Boolean);
  const header =
    metaParts.length > 0
      ? `关于任务卡 \`${cardId}\`（${metaParts.join(' · ')}）：`
      : `关于任务卡 \`${cardId}\`：`;

  const lines = [header];
  if (payload.blocker && payload.blocker.trim()) {
    lines.push(`卡点：${truncateText(payload.blocker, 120)}`);
  }
  if (payload.goal && payload.goal.trim()) {
    const cleanGoal = collapseWhitespace(payload.goal);
    if (cleanGoal !== collapseWhitespace(payload.title ?? '')) {
      lines.push(`目标：${truncateText(cleanGoal, 160)}`);
    }
  }
  return lines.join('\n');
}

/**
 * Appends a concise card reference to an existing draft while preventing
 * duplicate insertion if the card is already cited in the draft.
 */
export function appendWfCardToDraft(
  existingDraft: string,
  payload: WfCardDragPayload
): string {
  const cardId = payload.cardId.trim();
  if (!cardId) return existingDraft;
  if (existingDraft.toLowerCase().includes(`\`${cardId.toLowerCase()}\``)) {
    return existingDraft;
  }
  const reference = formatWfCardPromptReference(payload);
  if (!existingDraft.trim()) {
    return reference;
  }
  return `${existingDraft.replace(/\s+$/, '')}\n\n${reference}`;
}

function normalizeWfCardPayload(payload: WfCardDragPayload): WfCardDragPayload | null {
  const cardId = payload.cardId.trim();
  if (!cardId) return null;
  return {
    ...payload,
    cardId,
  };
}

/**
 * Adds a card chip item while deduplicating by `cardId` (case-insensitive).
 */
export function appendWfCardChip(
  items: WfCardDragPayload[],
  payload: WfCardDragPayload
): { items: WfCardDragPayload[]; added: boolean } {
  const normalized = normalizeWfCardPayload(payload);
  if (!normalized) return { items, added: false };
  const target = normalized.cardId.toLowerCase();
  if (items.some((item) => item.cardId.trim().toLowerCase() === target)) {
    return { items, added: false };
  }
  return { items: [...items, normalized], added: true };
}

/**
 * Removes a card chip item by `cardId` (case-insensitive).
 */
export function removeWfCardChip(
  items: WfCardDragPayload[],
  cardId: string
): WfCardDragPayload[] {
  const target = cardId.trim().toLowerCase();
  if (!target) return items;
  return items.filter((item) => item.cardId.trim().toLowerCase() !== target);
}

/**
 * Prepends formatted card references to the submitted prompt and shifts any
 * mention text spans to remain aligned with the composed message text.
 */
export function composePromptWithWfCards<TSpan extends { start: number; end: number }>(
  cards: WfCardDragPayload[],
  trimmedPrompt: string,
  trimmedSpans?: TSpan[]
): { text: string; spans?: TSpan[] } {
  if (!cards || cards.length === 0) {
    return trimmedSpans ? { text: trimmedPrompt, spans: trimmedSpans } : { text: trimmedPrompt };
  }
  const prefix = cards.map((card) => formatWfCardPromptReference(card)).join('\n\n');
  if (!trimmedPrompt) {
    return { text: prefix };
  }
  const separator = '\n\n';
  const delta = prefix.length + separator.length;
  const shiftedSpans =
    trimmedSpans && trimmedSpans.length > 0
      ? trimmedSpans.map((span) => ({
          ...span,
          start: span.start + delta,
          end: span.end + delta,
        }))
      : undefined;
  return shiftedSpans
    ? { text: `${prefix}${separator}${trimmedPrompt}`, spans: shiftedSpans }
    : { text: `${prefix}${separator}${trimmedPrompt}` };
}

const sessionWfCardDraftsCache = new Map<string, WfCardDragPayload[]>();

export function getSessionWfCardDrafts(sessionId: string): WfCardDragPayload[] {
  return sessionWfCardDraftsCache.get(sessionId) ?? [];
}

export function setSessionWfCardDrafts(
  sessionId: string,
  items: WfCardDragPayload[]
): void {
  if (items.length === 0) {
    sessionWfCardDraftsCache.delete(sessionId);
    return;
  }
  sessionWfCardDraftsCache.set(sessionId, items);
}

export function appendSessionWfCardDraft(
  sessionId: string,
  payload: WfCardDragPayload
): boolean {
  const current = getSessionWfCardDrafts(sessionId);
  const next = appendWfCardChip(current, payload);
  if (!next.added) return false;
  setSessionWfCardDrafts(sessionId, next.items);
  return true;
}

export function removeSessionWfCardDraft(
  sessionId: string,
  cardId: string
): WfCardDragPayload[] {
  const next = removeWfCardChip(getSessionWfCardDrafts(sessionId), cardId);
  setSessionWfCardDrafts(sessionId, next);
  return next;
}

export function clearSessionWfCardDrafts(sessionId: string): void {
  sessionWfCardDraftsCache.delete(sessionId);
}

export function writeWfCardDragData(
  dataTransfer: DataTransfer | null | undefined,
  payload: WfCardDragPayload
): void {
  const normalized: WfCardDragPayload = {
    ...payload,
    cardId: payload.cardId.trim(),
  };
  setInFlightWfCardDrag(normalized);
  bindWindowDragEnd();
  if (!dataTransfer) return;

  try {
    dataTransfer.effectAllowed = 'copyMove';
    dataTransfer.setData(WF_CARD_DRAG_TYPE, JSON.stringify(normalized));
    dataTransfer.setData('text/plain', formatWfCardPromptReference(normalized));
  } catch {
    // Ignore restricted/mocked DataTransfer errors while keeping in-flight state.
  }
}

export function hasWfCardTransfer(
  dataTransfer: DragTypes | null | undefined
): boolean {
  return toTypeArray(dataTransfer).some(
    (type) => type.toLowerCase() === WF_CARD_DRAG_TYPE
  );
}

export function readWfCardDragPayload(
  dataTransfer: DataTransfer | null | undefined
): WfCardDragPayload | null {
  if (dataTransfer) {
    try {
      const raw = dataTransfer.getData(WF_CARD_DRAG_TYPE);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<WfCardDragPayload>;
        if (parsed && typeof parsed.cardId === 'string' && parsed.cardId.trim()) {
          return {
            ...parsed,
            cardId: parsed.cardId.trim(),
          };
        }
      }
    } catch {
      // Fall back to in-flight payload below.
    }
  }
  return inFlightPayload;
}

/**
 * Cross-route handoff atom used when dropping a card onto the sidebar「主脑」
 * button or clicking a card's「发给主脑」button.
 */
export const pendingMainBrainCardDropAtom = atom<WfCardDragPayload | null>(null);
export const pendingMainBrainSessionMentionAtom = atom<string | null>(null);
