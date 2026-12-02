#!/usr/bin/env node
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const require = createRequire(import.meta.url);

function clip(value, limit) {
  const text = value.replace(/\s+/gu, ' ').trim();
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

function publicSource(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return {};
    return { url: url.origin + url.pathname };
  } catch {
    return {};
  }
}

export function readRadarCards(databasePath, at = Date.now()) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `
      SELECT d.id, d.sent_at, c.title, c.action_plan, c.external_url
      FROM deliveries AS d
      JOIN candidates AS c ON c.id = d.candidate_id
      JOIN memory_cards AS m ON m.card_key = d.card_key
      WHERE m.confidential = 0 AND TRIM(c.title) <> ''
      ORDER BY d.sent_at DESC, d.id DESC
      LIMIT 5
    `
      )
      .all();
    return {
      radarCards: {
        at,
        cards: rows.map((row) => ({
          id: String(row.id),
          title: clip(row.title, 80),
          description: clip(row.action_plan, 160),
          sentAt: row.sent_at,
          ...publicSource(row.external_url),
        })),
      },
    };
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
