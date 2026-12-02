/**
 * 雷达推送记录 → 首页「雷达推来的有价值消息」卡片。
 *
 * The local radar exporter projects delivered candidates from SQLite into
 * the machine's radarCards metadata, beside wfBoard and brainTasks.
 */

export type RadarHomeItem = {
  id: string;
  title: string;
  description: string;
  url?: string;
};

export type RadarCardRecord = RadarHomeItem & {
  /** 推送时间，Unix 秒（radar.db deliveries.sent_at 的原样单位） */
  sentAt?: number;
  track?: string;
  urgent?: boolean;
};

export type RadarCardsBoard = {
  /** 同步侧写入时间，毫秒 */
  at?: number;
  cards: RadarHomeItem[];
};

export const RADAR_CARDS_META_KEY = 'radarCards';
export const RADAR_CARDS_LIMIT = 5;
export const RADAR_TITLE_MAX = 80;
export const RADAR_DESCRIPTION_MAX = 160;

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
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 解析机器信息上的 radarCards（对象或 JSON 字符串）。
 * 格式不对返回 null；单条坏数据跳过；按 sentAt 倒序，最多取 RADAR_CARDS_LIMIT 条。
 */
export function parseRadarCards(raw: unknown): RadarCardsBoard | null {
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
  const records: RadarCardRecord[] = [];
  for (const item of obj.cards) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const id = clipped(row.id, 120);
    const title = clipped(row.title, RADAR_TITLE_MAX);
    if (!id || !title || seen.has(id)) continue;
    seen.add(id);
    const description =
      clipped(row.description, RADAR_DESCRIPTION_MAX) ??
      clipped(row.summary, RADAR_DESCRIPTION_MAX) ??
      clipped(row.preview, RADAR_DESCRIPTION_MAX) ??
      '';
    const sentAt =
      typeof row.sentAt === 'number' && Number.isFinite(row.sentAt) ? row.sentAt : undefined;
    records.push({
      id,
      title,
      description,
      url: httpUrl(row.url),
      sentAt,
      track: clipped(row.track, 40),
      urgent: row.urgent === true,
    });
  }

  records.sort((a, b) => (b.sentAt ?? 0) - (a.sentAt ?? 0));
  const cards: RadarHomeItem[] = records.slice(0, RADAR_CARDS_LIMIT).map((record) => ({
    id: record.id,
    title: record.title,
    description: record.description,
    ...(record.url ? { url: record.url } : {}),
  }));
  const at = typeof obj.at === 'number' && Number.isFinite(obj.at) ? obj.at : undefined;
  return at === undefined ? { cards } : { at, cards };
}

/**
 * 从一批机器信息里挑最新写入的一份 radarCards。
 * 没有写入过就返回空数组——卡片随之隐藏，不编造空内容。
 */
export function pickRadarCards(machines: Iterable<unknown>): RadarHomeItem[] {
  let best: RadarCardsBoard | null = null;
  let bestKey = -1;
  for (const machine of machines) {
    if (!machine || typeof machine !== 'object') continue;
    const parsed = parseRadarCards((machine as Record<string, unknown>)[RADAR_CARDS_META_KEY]);
    if (!parsed) continue;
    const key = parsed.at ?? 0;
    if (key > bestKey) {
      bestKey = key;
      best = parsed;
    }
  }
  return best?.cards ?? [];
}
