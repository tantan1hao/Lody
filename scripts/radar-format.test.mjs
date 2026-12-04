import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { readRadarCards } from './export-mobile-radar-cards.mjs';

const AT = Date.parse('2026-12-04T10:40:00+08:00');
const SENT_AT = AT / 1000 - 60;

function exportDeliveries(rows, at = AT) {
  const dir = mkdtempSync(join(tmpdir(), 'lody-radar-format-'));
  try {
    const path = join(dir, 'radar.db');
    const db = new DatabaseSync(path);
    try {
      db.exec(`
        CREATE TABLE deliveries (
          id INTEGER PRIMARY KEY, sent_at REAL, track TEXT, urgent INTEGER, message_preview TEXT
        )
      `);
      const insert = db.prepare('INSERT INTO deliveries VALUES (?, ?, ?, ?, ?)');
      for (const row of rows) {
        insert.run(row.id, row.sent_at, row.track, row.urgent, row.message_preview);
      }
    } finally {
      db.close();
    }
    return readRadarCards(path, at);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('exports a proactive notice with its conclusion, provenance, link and delivery timestamp', () => {
  const { radarCards, skipped } = exportDeliveries([
    {
      id: 1,
      sent_at: SENT_AT,
      track: 'track_a',
      urgent: 1,
      message_preview: [
        '[主动雷达] 征集仍开放（匹配 8/10）',
        '轨道: 外网机会匹配',
        '截止: 2026-12-06',
        '建议: 先核对报名条件。',
        '内部出处: 示例项目',
        '外部来源: 主办方公告 | https://example.invalid/call#details',
      ].join('\n'),
    },
  ]);

  assert.equal(skipped, 0);
  assert.deepEqual(radarCards.cards, [
    {
      id: 'd:1',
      action: '征集仍开放',
      who: '主办方公告',
      where: '示例项目',
      sourceKind: 'doc',
      sentAt: SENT_AT,
      url: 'https://example.invalid/call',
      lane: 'now',
    },
  ]);
});

test('keeps the four-line notice format', () => {
  const row = { sent_at: SENT_AT, track: 'track_a', urgent: 0 };
  const { radarCards, skipped } = exportDeliveries([
    {
      ...row,
      id: 1,
      message_preview: '谁：小李\n在哪：项目群\n要做：确认发布日期\n无链接',
    },
  ]);

  assert.equal(skipped, 0);
  assert.deepEqual(radarCards.cards, [
    {
      id: 'd:1',
      action: '确认发布日期',
      who: '小李',
      where: '项目群',
      sourceKind: 'group',
      sentAt: SENT_AT,
      lane: 'now',
    },
  ]);
});

test('reports one skip for unrecognized text in the delivery window', () => {
  const row = { sent_at: SENT_AT, track: 'track_a', urgent: 0 };
  const { radarCards, skipped } = exportDeliveries([
    { ...row, id: 1, message_preview: '一条普通文本' },
    { ...row, id: 2, sent_at: SENT_AT - 86400, message_preview: '过期的普通文本' },
  ]);

  assert.deepEqual(radarCards.cards, []);
  assert.equal(skipped, 1);
});

test('exports the four in-window cards from ten anonymized delivery samples', () => {
  const rows = JSON.parse(
    readFileSync(new URL('./fixtures/radar-deliveries-1204.json', import.meta.url), 'utf8')
  );
  assert.equal(rows.length, 10);
  const { radarCards, skipped } = exportDeliveries(rows);

  assert.equal(skipped, 0);
  assert.deepEqual(
    radarCards.cards.map((card) => [card.id, card.action, card.where, card.lane]),
    [
      ['d:12', '配额重置后应复验本机读数', 'bot:示例项目经理', 'digest'],
      [
        'd:11',
        '状态索引可用 SQLite WAL 加速读取',
        'session:示例会话 (2026-12-02T11:35:00)',
        'digest',
      ],
      ['d:10', '流式客户端更新了空闲超时机制', '外网机会匹配', 'digest'],
      ['d:9', '候选全部冷却后默认暂停派发', 'run:示例任务', 'digest'],
    ]
  );
  assert.equal(radarCards.cards[2].url, undefined);
  assert.equal(radarCards.cards[3].url, 'https://example.invalid/cooldowns');
});
