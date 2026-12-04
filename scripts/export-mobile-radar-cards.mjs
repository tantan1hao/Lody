#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const require = createRequire(import.meta.url);

const WINDOW_SEC = 24 * 60 * 60;
const LIMIT = 6;
const QUEUE_KEY = 'filter:queue';
const CHAT_LIST_KEY = 'lark:chat_list';
const EMPTY_ASKS = new Set([
  '看这条私信并回复',
  '有人点名你，需要你回复',
  '看这封白名单来信并决定要不要处理',
  '请处理这件需要你定的事',
  '请看一下并决定要不要处理',
]);
const SECRET =
  /sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/u;

function clip(value, limit) {
  const text = String(value ?? '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!text) return '';
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

function publicSource(value) {
  try {
    const url = new URL(String(value ?? '').trim());
    if (url.protocol !== 'https:' || url.username || url.password) return '';
    url.hash = '';
    return url.origin + url.pathname + url.search;
  } catch {
    return '';
  }
}

function sourceKind(where) {
  if (where.startsWith('私信')) return 'dm';
  if (where.includes('会议') || where.includes('妙记')) return 'meeting';
  if (where.includes('文档')) return 'doc';
  return 'group';
}

function tableExists(db, name) {
  return Boolean(
    db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
  );
}

function hasColumn(db, table, column) {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((row) => row.name === column);
}

function counterpart(where) {
  if (!String(where).startsWith('私信')) return '';
  return String(where).slice('私信'.length).trim();
}

function positionOf(url) {
  try {
    return new URL(String(url)).searchParams.get('position') || '';
  } catch {
    return '';
  }
}

function shanghaiStamp(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 10_000_000_000 ? Math.floor(value / 1000) : Math.floor(value);
  }
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(
    String(value ?? '').trim()
  );
  if (!match) return 0;
  const parsed = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4] || '00'}+08:00`);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : 0;
}

/** 对方消息里已经脱敏的一句。密钥格式整句丢掉。 */
export function oneSentence(value) {
  const text = String(value ?? '')
    .replace(/<[^>]+>/gu, ' ')
    .replace(/!\[[^\]]+\]\([^)]+\)/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!text || SECRET.test(text) || /^\[(?:image|file)/iu.test(text)) return '';
  const sentence = text.split(/[。！？!?]/u)[0]?.trim() ?? '';
  return clip(sentence, 80);
}

/**
 * 推给长官的正文是四行：谁、在哪、要做、链接。
 * candidates.action_plan 和 poll_seen.reason 不是这四行。
 */
export function parseBossNotice(body) {
  const fields = new Map();
  let link = '';
  for (const raw of String(body ?? '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const splitAt = line.indexOf('：');
    const key = splitAt > 0 ? line.slice(0, splitAt) : '';
    if (key === '谁' || key === '在哪' || key === '要做') {
      fields.set(key, line.slice(splitAt + 1).trim());
      continue;
    }
    link = line;
  }
  const action = clip(fields.get('要做'), 160);
  if (!action) return null;
  const where = clip(fields.get('在哪'), 40);
  const url = link === '无链接' || link === '无' ? '' : publicSource(link);
  return {
    action,
    who: clip(fields.get('谁'), 40),
    where,
    url,
    sourceKind: sourceKind(where),
  };
}

function parseProactiveNotice(body) {
  const [header, ...lines] = String(body ?? '')
    .trim()
    .split('\n');
  const title = /^\[主动雷达\]\s*(.+)$/u.exec(header)?.[1];
  if (!title || SECRET.test(body)) return null;

  const fields = new Map();
  for (const line of lines) {
    const field = /^\s*(轨道|建议|内部出处|外部来源|关联出处)[:：]\s*(.*?)\s*$/u.exec(line);
    if (field) fields.set(field[1], field[2]);
  }
  const action = clip(title.replace(/\s*[（(]匹配\s+\d+\/10[）)]\s*$/u, ''), 160);
  const track = fields.get('轨道');
  if (!action || !track || !fields.get('建议')) return null;

  const [source, link] = (fields.get('外部来源') || fields.get('关联出处') || '').split('|');
  const where = clip(fields.get('内部出处') || track, 40);
  const url = publicSource(link);
  return {
    action,
    who: clip(source, 40),
    where,
    url,
    sourceKind: source ? 'doc' : sourceKind(where),
  };
}

function cardFromNotice(id, notice, sentAt, lane, timeKnown) {
  return {
    id,
    action: notice.action,
    who: notice.who,
    where: notice.where,
    sourceKind: notice.sourceKind,
    sentAt,
    ...(timeKnown ? {} : { timeKnown: false }),
    ...(notice.url ? { url: notice.url } : {}),
    lane,
  };
}

function fromDeliveries(db, since) {
  const cards = [];
  let skipped = 0;
  if (!tableExists(db, 'deliveries') || !hasColumn(db, 'deliveries', 'message_preview'))
    return { cards, skipped };
  const urgent = hasColumn(db, 'deliveries', 'urgent') ? 'urgent' : 'NULL AS urgent';
  const rows = db
    .prepare(
      `
      SELECT id, sent_at, message_preview, ${urgent}
      FROM deliveries
      WHERE sent_at >= ?
      ORDER BY sent_at DESC, id DESC
    `
    )
    .all(since);
  for (const row of rows) {
    const proactive = String(row.message_preview ?? '')
      .trimStart()
      .startsWith('[主动雷达]');
    const notice = proactive
      ? parseProactiveNotice(row.message_preview)
      : parseBossNotice(row.message_preview);
    if (!notice) {
      skipped += 1;
      continue;
    }
    const lane = proactive && row.urgent === 0 ? 'digest' : 'now';
    cards.push(cardFromNotice(`d:${row.id}`, notice, row.sent_at, lane, true));
  }
  return { cards, skipped };
}

function fromQueue(db, since, at) {
  if (!tableExists(db, 'settings')) return [];
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(QUEUE_KEY);
  if (!row || typeof row.value !== 'string') return [];
  let items;
  try {
    items = JSON.parse(row.value);
  } catch (error) {
    throw new Error(
      `radar queue is not valid JSON: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (!Array.isArray(items)) {
    throw new Error(`radar queue is not an array: ${items === null ? 'null' : typeof items}`);
  }
  return items.flatMap((item, index) => {
    if (!item || typeof item !== 'object') return [];
    const notice = parseBossNotice(item.body);
    const noon = Date.parse(`${item.day}T12:00:00+08:00`);
    if (!notice || !Number.isFinite(noon)) return [];
    const sentAt = Math.min(noon, at) / 1000;
    if (sentAt < since) return [];
    const stored = oneSentence(item.text ?? item.summary);
    const id = `n:${createHash('sha256').update(String(item.body)).digest('hex').slice(0, 12)}`;
    const card = cardFromNotice(id, notice, sentAt, 'digest', false);
    if (stored && EMPTY_ASKS.has(card.action)) card.action = stored;
    const stamped = shanghaiStamp(item.sentAt ?? item.ts);
    if (stamped > 0 && stamped <= at / 1000) {
      card.sentAt = stamped;
      delete card.timeKnown;
    }
    return [{ ...card, rank: index }];
  });
}

function applyDmLines(cards, lines) {
  const usable = (Array.isArray(lines) ? lines : []).flatMap((line) => {
    const text = oneSentence(line?.text);
    const sentAt = shanghaiStamp(line?.sentAt);
    const chat = clip(line?.chat, 40);
    if (!text || !sentAt || !chat) return [];
    return [
      {
        chat,
        sender: clip(line?.sender, 40),
        position: String(line?.position ?? ''),
        sentAt,
        text,
      },
    ];
  });
  return cards.map((card) => {
    if (!EMPTY_ASKS.has(card.action)) return card;
    const other = counterpart(card.where);
    if (!other) return card;
    const position = positionOf(card.url);
    const mine = usable.find((line) => line.chat === other && line.position === position);
    let chosen = mine && mine.sender === other ? mine : null;
    if (!chosen) {
      const limit = mine?.sentAt ?? Number.POSITIVE_INFINITY;
      chosen = usable
        .filter((line) => line.chat === other && line.sender === other && line.sentAt <= limit)
        .sort((a, b) => b.sentAt - a.sentAt || Number(b.position) - Number(a.position))[0];
    }
    if (!chosen) return card;
    const next = { ...card, action: chosen.text, sentAt: chosen.sentAt };
    delete next.timeKnown;
    return next;
  });
}

function presentSender(card) {
  const other = counterpart(card.where);
  if (!other) return card;
  return { ...card, who: other, where: '私信' };
}

function mergeSameMatter(cards) {
  const groups = new Map();
  for (const card of cards) {
    const key = `${card.who}\0${card.where}\0${card.action}`;
    const prev = groups.get(key);
    if (!prev) {
      groups.set(key, { ...card, count: 1 });
      continue;
    }
    const count = prev.count + 1;
    const newer =
      (card.sentAt ?? 0) > (prev.sentAt ?? 0) ||
      ((card.sentAt ?? 0) === (prev.sentAt ?? 0) && (card.rank ?? 0) >= (prev.rank ?? 0));
    groups.set(key, { ...(newer ? card : prev), count });
  }
  return [...groups.values()].map((card) => {
    if (card.count > 1) return card;
    const { count, ...rest } = card;
    return rest;
  });
}

function chatList(db) {
  if (!tableExists(db, 'settings')) return [];
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(CHAT_LIST_KEY);
  if (!row || typeof row.value !== 'string') return [];
  try {
    const parsed = JSON.parse(row.value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function loadDmLines(db, cards) {
  if (process.env.LODY_RADAR_DM === '0') return [];
  const names = new Set(
    cards.flatMap((card) => {
      if (!EMPTY_ASKS.has(card.action)) return [];
      const other = counterpart(card.where);
      return other ? [other] : [];
    })
  );
  if (!names.size) return [];
  const days = cards
    .map((card) => {
      const day = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date(card.sentAt * 1000));
      return day;
    })
    .sort();
  const start = `${days[0]}T00:00:00+08:00`;
  const endMs = Date.parse(`${days[days.length - 1]}T00:00:00+08:00`) + 2 * 24 * 60 * 60 * 1000;
  const end = new Date(endMs).toISOString();
  const lines = [];
  for (const chat of chatList(db)) {
    const name = String(chat?.name ?? '').trim();
    const id = String(chat?.chat_id ?? '').trim();
    if (!names.has(name) || String(chat?.chat_mode ?? '').toLowerCase() !== 'p2p' || !id) continue;
    let payload = '';
    try {
      payload = execFileSync(
        'lark-cli',
        [
          'im',
          '+chat-messages-list',
          '--as',
          'user',
          '--chat-id',
          id,
          '--start',
          start,
          '--end',
          end,
          '--order',
          'asc',
          '--page-size',
          '50',
          '--no-reactions',
          '--format',
          'json',
        ],
        { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] }
      );
    } catch {
      continue;
    }
    let messages = [];
    try {
      const data = JSON.parse(payload);
      messages = data?.data?.messages ?? data?.messages ?? [];
    } catch {
      continue;
    }
    for (const message of messages) {
      if (!message || message.deleted) continue;
      lines.push({
        chat: name,
        sender: message?.sender?.name ?? '',
        position: positionOf(message?.message_app_link),
        sentAt: shanghaiStamp(message?.create_time),
        text: message?.content ?? '',
      });
    }
  }
  return lines;
}

export function readRadarCards(databasePath, at = Date.now(), options = {}) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const since = at / 1000 - WINDOW_SEC;
    const deliveries = fromDeliveries(db, since);
    const byId = new Map();
    for (const card of [...fromQueue(db, since, at), ...deliveries.cards]) {
      if (!byId.has(card.id)) byId.set(card.id, card);
    }
    let cards = [...byId.values()];
    const lines = [
      ...(Array.isArray(options.lines) ? options.lines : []),
      ...(options.fetchDm ? loadDmLines(db, cards) : []),
    ];
    cards = mergeSameMatter(applyDmLines(cards, lines).map(presentSender));
    cards = cards
      .sort((a, b) => {
        const byTime = b.sentAt - a.sentAt;
        if (byTime) return byTime;
        const byRank = (b.rank ?? 0) - (a.rank ?? 0);
        if (byRank) return byRank;
        return String(b.id).localeCompare(String(a.id));
      })
      .slice(0, LIMIT)
      .map(({ rank, ...card }) => card);
    const { skipped } = deliveries;
    if (options.fetchDm && skipped) console.warn(JSON.stringify({ skipped }));
    return { radarCards: { at, cards }, skipped };
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3 || process.argv[2] === '--help') {
    console.error('Usage: node scripts/export-mobile-radar-cards.mjs <radar.db>');
    console.error('Writes a radarCards patch for the workspace machine metadata publisher.');
    process.exitCode = process.argv[2] === '--help' ? 0 : 2;
  } else {
    console.log(JSON.stringify(readRadarCards(process.argv[2], Date.now(), { fetchDm: true })));
  }
}
