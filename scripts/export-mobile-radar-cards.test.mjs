import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('exports recent delivered, shareable candidates as a machine metadata patch', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lody-radar-'));
  const nowSec = Date.now() / 1000;
  try {
    const filename = join(directory, 'radar.db');
    const db = new DatabaseSync(filename);
    try {
      db.exec(`
        CREATE TABLE candidates(
          id INTEGER PRIMARY KEY, title TEXT, action_plan TEXT, external_url TEXT, external_provenance TEXT
        );
        CREATE TABLE deliveries(id INTEGER PRIMARY KEY, candidate_id INTEGER, card_key TEXT, sent_at REAL);
        CREATE TABLE memory_cards(card_key TEXT PRIMARY KEY, confidential INTEGER);
        CREATE TABLE poll_seen(
          dedupe_key TEXT, kind TEXT, mode TEXT, reason TEXT, sender TEXT, pushed_at REAL
        );
        INSERT INTO memory_cards VALUES ('private', 1), ('public', 0);
        INSERT INTO candidates VALUES
          (1, 'Sent', 'Review the link', 'https://example.invalid/notes?ref=feed#section', '例行周报'),
          (2, 'Private', 'Keep private', '', ''),
          (3, 'Unsent', 'Not delivered', '', ''),
          (4, 'Later', 'Read the note', 'file:///private.txt', '/Users/hidden/notes'),
          (5, 'Unknown', 'No visibility record', '', ''),
          (6, 'Old', 'Too old to show', '', '上周');
        INSERT INTO deliveries VALUES
          (1, 1, 'public', ${nowSec - 60}),
          (2, 2, 'private', ${nowSec - 30}),
          (3, 4, 'public', ${nowSec - 20}),
          (4, 5, 'unknown', ${nowSec - 10}),
          (5, 6, 'public', ${nowSec - 90000});
        INSERT INTO poll_seen VALUES
          ('secret-key', 'message', 'digest', '汇总里值得看的一条', 'redacted-sender:abc', ${nowSec - 5}),
          ('quiet', 'dm', 'drop', '丢掉的不出现', '某人', ${nowSec - 5});
      `);
    } finally {
      db.close();
    }
    const script = fileURLToPath(new URL('./export-mobile-radar-cards.mjs', import.meta.url));
    const stdout = execFileSync(process.execPath, [
      '--disable-warning=ExperimentalWarning',
      script,
      filename,
    ]);
    const { radarCards } = JSON.parse(stdout);
    assert.deepEqual(
      radarCards.cards.map(({ sentAt, ...card }) => card),
      [
        {
          id: 'p:8f3c0b0e0d4a',
          action: '汇总里值得看的一条',
          who: '',
          where: '飞书群',
          sourceKind: 'group',
          lane: 'digest',
        },
        {
          id: 'd:3',
          action: 'Read the note',
          who: '',
          where: '',
          sourceKind: 'group',
          lane: 'now',
        },
        {
          id: 'd:1',
          action: 'Review the link',
          who: '',
          where: '例行周报',
          sourceKind: 'doc',
          url: 'https://example.invalid/notes',
          lane: 'now',
        },
      ].map(({ id, ...rest }) => (id.startsWith('p:') ? { id: radarCards.cards[0].id, ...rest } : { id, ...rest }))
    );
    assert.match(radarCards.cards[0].id, /^p:[0-9a-f]{12}$/);
    assert.ok(radarCards.cards.every((card) => card.sentAt > nowSec - 86400));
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
    assert.deepEqual(patch.radarCards.cards, radarCards.cards);
    assert.equal(patch.brainTasks.tasks[0].title, 'Decision');
    assert.equal(patch.brainTasks.at, patch.radarCards.at);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
