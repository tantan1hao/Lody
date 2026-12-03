#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const require = createRequire(import.meta.url);

const WINDOW_SEC = 24 * 60 * 60;
const LIMIT = 6;
const QUEUE_KEY = 'filter:queue';

function clip(value, limit) {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim();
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
  return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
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

function cardFromNotice(id, notice, sentAt, lane) {
  return {
    id,
    action: notice.action,
    who: notice.who,
    where: notice.where,
    sourceKind: notice.sourceKind,
    sentAt,
    ...(notice.url ? { url: notice.url } : {}),
    lane,
  };
}

function fromDeliveries(db, since) {
  if (!tableExists(db, 'deliveries') || !hasColumn(db, 'deliveries', 'message_preview')) return [];
  const rows = db
    .prepare(
      `
      SELECT id, sent_at, message_preview
      FROM deliveries
      WHERE sent_at >= ?
      ORDER BY sent_at DESC, id DESC
    `
    )
    .all(since);
  return rows.flatMap((row) => {
    const notice = parseBossNotice(row.message_preview);
    if (!notice) return [];
    return [cardFromNotice(`d:${row.id}`, notice, row.sent_at, 'now')];
  });
}

function fromQueue(db, since, at) {
  if (!tableExists(db, 'settings')) return [];
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(QUEUE_KEY);
  if (!row || typeof row.value !== 'string') return [];
  let items;
  try {
    items = JSON.parse(row.value);
  } catch {
    return [];
  }
  if (!Array.isArray(items)) return [];
  return items.flatMap((item, index) => {
    if (!item || typeof item !== 'object') return [];
    const notice = parseBossNotice(item.body);
    const noon = Date.parse(`${item.day}T12:00:00+08:00`);
    if (!notice || !Number.isFinite(noon)) return [];
    const sentAt = Math.min(noon, at) / 1000;
    if (sentAt < since) return [];
    const id = `n:${createHash('sha256').update(String(item.body)).digest('hex').slice(0, 12)}`;
    return [{ ...cardFromNotice(id, notice, sentAt, 'digest'), rank: index }];
  });
}

export function readRadarCards(databasePath, at = Date.now()) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const since = at / 1000 - WINDOW_SEC;
    const byId = new Map();
    for (const card of [...fromQueue(db, since, at), ...fromDeliveries(db, since)]) {
      if (!byId.has(card.id)) byId.set(card.id, card);
    }
    const cards = [...byId.values()]
      .sort((a, b) => {
        const byTime = b.sentAt - a.sentAt;
        if (byTime) return byTime;
        const byRank = (b.rank ?? 0) - (a.rank ?? 0);
        if (byRank) return byRank;
        return String(b.id).localeCompare(String(a.id));
      })
      .slice(0, LIMIT)
      .map(({ rank, ...card }) => card);
    return { radarCards: { at, cards } };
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
    console.log(JSON.stringify(readRadarCards(process.argv[2])));
  }
}
