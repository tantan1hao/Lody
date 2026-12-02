#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const require = createRequire(import.meta.url);

const WINDOW_SEC = 24 * 60 * 60;
const LIMIT = 6;

function clip(value, limit) {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim();
  if (!text) return '';
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

function publicSource(value) {
  try {
    const url = new URL(String(value ?? ''));
    if (url.protocol !== 'https:' || url.username || url.password) return '';
    return url.origin + url.pathname;
  } catch {
    return '';
  }
}

function safeLabel(value, limit) {
  const text = clip(value, limit);
  if (!text || text.startsWith('redacted-sender:') || text.includes('://') || text.includes('/')) {
    return '';
  }
  return text;
}

function sourceKind(kind, url) {
  if (kind === 'dm') return 'dm';
  if (kind === 'doc') return 'doc';
  if (kind === 'meeting' || kind === 'minutes') return 'meeting';
  if (kind === 'message' || kind === 'group') return 'group';
  return url ? 'doc' : 'group';
}

function tableExists(db, name) {
  return Boolean(
    db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
  );
}

function fromDeliveries(db, since) {
  if (!tableExists(db, 'deliveries') || !tableExists(db, 'candidates') || !tableExists(db, 'memory_cards')) {
    return [];
  }
  const rows = db
    .prepare(
      `
      SELECT d.id, d.sent_at, c.title, c.action_plan, c.external_url, c.external_provenance
      FROM deliveries AS d
      JOIN candidates AS c ON c.id = d.candidate_id
      JOIN memory_cards AS m ON m.card_key = d.card_key
      WHERE m.confidential = 0 AND d.sent_at >= ?
      ORDER BY d.sent_at DESC, d.id DESC
    `
    )
    .all(since);
  return rows.flatMap((row) => {
    const action = clip(row.action_plan, 160) || clip(row.title, 160);
    if (!action) return [];
    const url = publicSource(row.external_url);
    const where = safeLabel(row.external_provenance, 40);
    return [
      {
        id: `d:${row.id}`,
        action,
        who: '',
        where,
        sourceKind: sourceKind('', url),
        sentAt: row.sent_at,
        ...(url ? { url } : {}),
        lane: 'now',
      },
    ];
  });
}

function fromPoll(db, since) {
  if (!tableExists(db, 'poll_seen')) return [];
  const rows = db
    .prepare(
      `
      SELECT dedupe_key, kind, mode, reason, sender, pushed_at
      FROM poll_seen
      WHERE mode IN ('push', 'pushed', 'digest')
        AND pushed_at >= ?
        AND length(trim(reason)) > 0
      ORDER BY pushed_at DESC
    `
    )
    .all(since);
  return rows.flatMap((row) => {
    const action = clip(row.reason, 160);
    if (!action) return [];
    const kind = sourceKind(row.kind, '');
    const where =
      kind === 'dm' ? '私信' : kind === 'doc' ? '文档' : kind === 'meeting' ? '会议' : '飞书群';
    const id = `p:${createHash('sha256').update(String(row.dedupe_key)).digest('hex').slice(0, 12)}`;
    return [
      {
        id,
        action,
        who: safeLabel(row.sender, 40),
        where,
        sourceKind: kind,
        sentAt: row.pushed_at,
        lane: row.mode === 'digest' ? 'digest' : 'now',
      },
    ];
  });
}

export function readRadarCards(databasePath, at = Date.now()) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const since = at / 1000 - WINDOW_SEC;
    const byId = new Map();
    for (const card of [...fromPoll(db, since), ...fromDeliveries(db, since)]) {
      if (!byId.has(card.id)) byId.set(card.id, card);
    }
    const cards = [...byId.values()]
      .sort((a, b) => b.sentAt - a.sentAt || String(b.id).localeCompare(String(a.id)))
      .slice(0, LIMIT);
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
