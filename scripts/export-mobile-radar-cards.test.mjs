import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readRadarCards } from './export-mobile-radar-cards.mjs';

const AT = Date.parse('2026-12-03T01:08:00.000Z');

function notice(who, where, action, link) {
  return `谁：${who}\n在哪：${where}\n要做：${action}\n${link}`;
}

test('exports the desensitized four-line boss notices, newest first, and skips scout pitches', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lody-radar-'));
  try {
    const filename = join(directory, 'radar.db');
    const db = new DatabaseSync(filename);
    try {
      db.exec(`
        CREATE TABLE candidates(
          id INTEGER PRIMARY KEY, title TEXT, action_plan TEXT, external_url TEXT, external_provenance TEXT
        );
        CREATE TABLE deliveries(
          id INTEGER PRIMARY KEY, candidate_id INTEGER, card_key TEXT, sent_at REAL, message_preview TEXT
        );
        CREATE TABLE memory_cards(card_key TEXT PRIMARY KEY, confidential INTEGER);
        CREATE TABLE poll_seen(
          dedupe_key TEXT, kind TEXT, mode TEXT, reason TEXT, sender TEXT, pushed_at REAL
        );
        CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT);
      `);
      const queue = [
        {
          day: '2020-01-01',
          body: notice('旧人', '旧群', '太旧的一条', '无链接'),
        },
        {
          day: '2026-12-02',
          body: notice('李四', '私信 李四', '看这条私信并回复', '无链接'),
        },
        {
          day: '2026-12-03',
          body: notice('测试员', '项目群', '请定发布日期', 'https://example.invalid/chat?room=1#top'),
        },
        { day: '2026-12-03', body: 'EP01 audio/hud 不是四行通知' },
      ];
      db.prepare('INSERT INTO settings(key, value) VALUES (?, ?)').run(
        'filter:queue',
        JSON.stringify(queue)
      );
      db.prepare(
        'INSERT INTO deliveries(id, candidate_id, card_key, sent_at, message_preview) VALUES (?, ?, ?, ?, ?)'
      ).run(
        1,
        1,
        'public',
        AT / 1000 - 3600,
        notice('王五', '会议纪要', '确认会议结论', 'https://example.invalid/notes?id=9')
      );
      db.prepare(
        'INSERT INTO deliveries(id, candidate_id, card_key, sent_at, message_preview) VALUES (?, ?, ?, ?, ?)'
      ).run(
        2,
        2,
        'public',
        AT / 1000 - 10,
        '[主动雷达] 返修场景时改 accept-gate：tree-sitter 的 concatenation 节点要递归拆开'
      );
      db.prepare(
        'INSERT INTO candidates(id, title, action_plan, external_url, external_provenance) VALUES (?, ?, ?, ?, ?)'
      ).run(
        2,
        'EP01 audio/hud',
        '把 audio/hud 的空白图设成 34.800 秒',
        'https://example.invalid/hud',
        '文档'
      );
      db.prepare(
        'INSERT INTO poll_seen(dedupe_key, kind, mode, reason, sender, pushed_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).run('secret-key', 'doc', 'pushed', 'accept-gate tree-sitter', '某人', AT / 1000 - 5);
    } finally {
      db.close();
    }

    const { radarCards } = readRadarCards(filename, AT);
    const visible = radarCards.cards.map(({ sentAt, ...card }) => card);
    assert.deepEqual(
      visible.map((card) => card.action),
      ['请定发布日期', '确认会议结论', '看这条私信并回复']
    );
    assert.match(visible[0].id, /^n:[0-9a-f]{12}$/);
    assert.equal(visible[1].id, 'd:1');
    assert.deepEqual(
      { ...visible[0], id: 'n' },
      {
        id: 'n',
        action: '请定发布日期',
        who: '测试员',
        where: '项目群',
        sourceKind: 'group',
        url: 'https://example.invalid/chat?room=1',
        lane: 'digest',
      }
    );
    assert.equal(visible[1].who, '王五');
    assert.equal(visible[1].where, '会议纪要');
    assert.equal(visible[1].sourceKind, 'meeting');
    assert.equal(visible[1].url, 'https://example.invalid/notes?id=9');
    assert.equal(visible[1].lane, 'now');
    assert.equal(visible[2].sourceKind, 'dm');
    assert.equal(visible[2].url, undefined);
    assert.ok(radarCards.cards.every((card) => card.sentAt <= AT / 1000));
    assert.ok(radarCards.cards.every((card) => card.sentAt > AT / 1000 - 86400));
    const dumped = JSON.stringify(radarCards);
    assert.equal(dumped.includes('tree-sitter'), false);
    assert.equal(dumped.includes('audio/hud'), false);
    assert.equal(dumped.includes('secret-key'), false);
    assert.equal(dumped.includes('太旧的一条'), false);

    const ledger = join(directory, 'brain.json');
    writeFileSync(
      ledger,
      JSON.stringify({ tasks: [{ id: 'wait', title: 'Decision', status: '等长官' }] })
    );
    const publisher = fileURLToPath(new URL('./brain-tasks-sync.mjs', import.meta.url));
    const publication = execFileSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        publisher,
        '--dry-run',
        '--radar-db',
        filename,
        '--ledger',
        ledger,
        '--state',
        join(directory, 'state.json'),
        '--room',
        'machine-fixture',
      ],
      { encoding: 'utf8' }
    );
    const patch = JSON.parse(publication.slice(publication.indexOf('\n{') + 1));
    assert.equal(patch.radarCards.cards[0].action, '请定发布日期');
    assert.equal(patch.radarCards.cards.some((card) => String(card.action).includes('tree-sitter')), false);
    assert.equal(patch.brainTasks.tasks[0].title, 'Decision');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('keeps at most six four-line notices', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lody-radar-cap-'));
  try {
    const filename = join(directory, 'radar.db');
    const db = new DatabaseSync(filename);
    try {
      db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT)');
      const queue = Array.from({ length: 8 }, (_, index) => ({
        day: '2026-12-03',
        body: notice('测试员', '项目群', `第${index}条`, '无链接'),
      }));
      db.prepare('INSERT INTO settings(key, value) VALUES (?, ?)').run(
        'filter:queue',
        JSON.stringify(queue)
      );
    } finally {
      db.close();
    }
    const { radarCards } = readRadarCards(filename, AT);
    assert.equal(radarCards.cards.length, 6);
    assert.deepEqual(
      radarCards.cards.map((card) => card.action),
      ['第7条', '第6条', '第5条', '第4条', '第3条', '第2条']
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
