/**
 * 雷达只读 feed → 手机首页紧凑列表。
 * 机器信息上的 radarCards 只带已经脱敏的结论和出处。
 */

export type RadarSourceKind = 'group' | 'dm' | 'doc' | 'meeting';
export type RadarLane = 'now' | 'digest';

export type RadarHomeCard = {
  id: string;
  action: string;
  who: string;
  where: string;
  sourceKind: RadarSourceKind;
  sentAt?: number;
  /** False when the feed only knows the day, so the clock must not invent a time. */
  timeKnown?: boolean;
  /** Same source and same matter folded into this row. */
  count?: number;
  url?: string;
  lane: RadarLane;
};

export type RadarCardsBoard = {
  at?: number;
  cards: RadarHomeCard[];
};

export const RADAR_CARDS_META_KEY = 'radarCards';
export const RADAR_CARDS_LIMIT = 6;
export const RADAR_WINDOW_MS = 24 * 60 * 60 * 1000;
const ACTION_MAX = 160;
const LABEL_MAX = 40;

const SOURCE_KINDS: Record<string, RadarSourceKind> = {
  group: 'group',
  chat: 'group',
  message: 'group',
  'feishu-group': 'group',
  dm: 'dm',
  private: 'dm',
  doc: 'doc',
  document: 'doc',
  file: 'doc',
  meeting: 'meeting',
  minutes: 'meeting',
};

function clipped(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/\s+/gu, ' ').trim();
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function httpUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) {
      return undefined;
    }
    url.hash = '';
    return url.origin + url.pathname + url.search;
  } catch {
    return undefined;
  }
}

function sentAtSeconds(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  return value > 1e12 ? value / 1000 : value;
}

function sourceKindOf(value: unknown, url: string | undefined): RadarSourceKind {
  const key = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return SOURCE_KINDS[key] ?? (url ? 'doc' : 'group');
}

function laneOf(value: unknown): RadarLane | undefined {
  if (value === 'digest') return 'digest';
  if (value === 'now' || value === 'push' || value === 'pushed' || value === undefined)
    return 'now';
  return undefined;
}

function withinWindow(sentAt: number | undefined, nowMs: number | undefined): boolean {
  if (nowMs === undefined) return true;
  if (sentAt === undefined) return false;
  const atMs = sentAt * 1000;
  return atMs <= nowMs && nowMs - atMs <= RADAR_WINDOW_MS;
}

export function radarBrainSentence(card: RadarHomeCard): string {
  const place = [card.who, card.where].filter(Boolean).join(' / ');
  return place ? `${place}：${card.action}` : card.action;
}

function shanghaiDay(ms: number): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}

function previousShanghaiDay(day: string): string {
  const [year, month, date] = day.split('-').map(Number);
  const prior = new Date(Date.UTC(year, month - 1, date) - 86_400_000);
  const monthText = String(prior.getUTCMonth() + 1).padStart(2, '0');
  const dateText = String(prior.getUTCDate()).padStart(2, '0');
  return `${prior.getUTCFullYear()}-${monthText}-${dateText}`;
}

export function radarClock(sentAt: number | undefined, nowMs: number, timeKnown = true): string {
  if (!sentAt) return '';
  const date = new Date(sentAt * 1000);
  const time = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(date);
  const day = shanghaiDay(sentAt * 1000);
  const today = shanghaiDay(nowMs);
  const label = day === today ? '' : day === previousShanghaiDay(today) ? '昨天' : day.slice(5);
  if (!timeKnown) return label;
  return label ? `${label} ${time}` : time;
}

/**
 * 解析机器信息上的 radarCards。格式不对返回 null。
 * 传入 now（毫秒）时只留最近 24 小时，按时间倒序，最多 6 条。
 */
export function parseRadarCards(raw: unknown, nowMs?: number): RadarCardsBoard | null {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (!Array.isArray(obj.cards)) return null;

  const seen = new Set<string>();
  const records: RadarHomeCard[] = [];
  for (const item of obj.cards) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const id = clipped(row.id, 120);
    const action =
      clipped(row.action, ACTION_MAX) ??
      clipped(row.conclusion, ACTION_MAX) ??
      clipped(row.description, ACTION_MAX) ??
      clipped(row.summary, ACTION_MAX) ??
      clipped(row.preview, ACTION_MAX) ??
      clipped(row.title, ACTION_MAX);
    const lane = laneOf(row.lane);
    if (!id || !action || !lane || seen.has(id)) continue;
    seen.add(id);
    const url = httpUrl(row.url);
    const sentAt = sentAtSeconds(row.sentAt);
    if (!withinWindow(sentAt, nowMs)) continue;
    const count =
      typeof row.count === 'number' && Number.isInteger(row.count) && row.count > 1
        ? Math.min(row.count, 99)
        : undefined;
    records.push({
      id,
      action,
      who: clipped(row.who, LABEL_MAX) ?? clipped(row.sender, LABEL_MAX) ?? '',
      where: clipped(row.where, LABEL_MAX) ?? clipped(row.sourceName, LABEL_MAX) ?? '',
      sourceKind: sourceKindOf(row.sourceKind ?? row.kind, url),
      ...(sentAt !== undefined ? { sentAt } : {}),
      ...(row.timeKnown === false ? { timeKnown: false } : {}),
      ...(count !== undefined ? { count } : {}),
      ...(url ? { url } : {}),
      lane,
    });
  }

  records.sort((a, b) => (b.sentAt ?? 0) - (a.sentAt ?? 0));
  const at = typeof obj.at === 'number' && Number.isFinite(obj.at) ? obj.at : undefined;
  return at === undefined
    ? { cards: records.slice(0, RADAR_CARDS_LIMIT) }
    : { at, cards: records.slice(0, RADAR_CARDS_LIMIT) };
}

/** `never`：没有一份雷达板。`unknown`：有板但没有生成时间。数字是 `radarCards.at`。 */
export type RadarSync = 'never' | 'unknown' | number;

export const RADAR_STALE_MS = 2 * 60 * 60 * 1000;

export function pickRadarHome(
  machines: Iterable<unknown>,
  nowMs?: number
): { cards: RadarHomeCard[]; sync: RadarSync } {
  let best: RadarCardsBoard | null = null;
  let bestKey = -1;
  for (const machine of machines) {
    if (!machine || typeof machine !== 'object') continue;
    const parsed = parseRadarCards(
      (machine as Record<string, unknown>)[RADAR_CARDS_META_KEY],
      nowMs
    );
    if (!parsed) continue;
    const key = parsed.at ?? 0;
    if (key > bestKey) {
      bestKey = key;
      best = parsed;
    }
  }
  if (!best) return { cards: [], sync: 'never' };
  return { cards: best.cards, sync: typeof best.at === 'number' ? best.at : 'unknown' };
}

export function pickRadarCards(machines: Iterable<unknown>, nowMs?: number): RadarHomeCard[] {
  return pickRadarHome(machines, nowMs).cards;
}

function syncAtMs(at: number): number {
  if (at > 1e12) return at;
  if (at > 1e9) return at * 1000;
  return at;
}

/** 上海时区的 HH:MM，和雷达卡片时钟同一套。 */
export function radarSyncClock(atMs: number): string {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(atMs));
}

/** 没有卡片时该显示哪一种空态。文案在组件里走 i18n，这里只决定种类和钟点。 */
export type RadarEmptyState =
  | { kind: 'never'; stale: false }
  | { kind: 'watching'; stale: false }
  | { kind: 'watchingAt'; time: string; stale: false }
  | { kind: 'stale'; hours: number; stale: true };

export function radarEmptyState(sync: RadarSync, nowMs: number): RadarEmptyState {
  if (sync === 'never') return { kind: 'never', stale: false };
  if (sync === 'unknown' || !Number.isFinite(sync)) return { kind: 'watching', stale: false };
  const atMs = syncAtMs(sync);
  const age = nowMs - atMs;
  if (age > RADAR_STALE_MS) {
    return { kind: 'stale', hours: Math.floor(age / (60 * 60 * 1000)), stale: true };
  }
  return { kind: 'watchingAt', time: radarSyncClock(atMs), stale: false };
}
