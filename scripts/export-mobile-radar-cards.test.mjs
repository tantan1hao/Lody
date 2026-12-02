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
  try {
    const filename = join(directory, 'radar.db');
    const db = new DatabaseSync(filename);
    try {
      db.exec(`
        CREATE TABLE candidates(id INTEGER PRIMARY KEY, title TEXT, action_plan TEXT, external_url TEXT);
        CREATE TABLE deliveries(id INTEGER PRIMARY KEY, candidate_id INTEGER, card_key TEXT, sent_at REAL);
        CREATE TABLE memory_cards(card_key TEXT PRIMARY KEY, confidential INTEGER);
        INSERT INTO memory_cards VALUES ('private', 1), ('public', 0);
        INSERT INTO candidates VALUES
          (1, 'Sent', 'Review the link', 'https://example.invalid/notes?ref=feed#section'),
          (2, 'Private', 'Keep private', ''),
          (3, 'Unsent', 'Not delivered', ''),
          (4, 'Later', 'Read the note', 'file:///private.txt'),
          (5, 'Unknown', 'No visibility record', '');
        INSERT INTO deliveries VALUES
          (1, 1, 'public', 10),
          (2, 2, 'private', 30),
          (3, 4, 'public', 20),
          (4, 5, 'unknown', 40);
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
    assert.deepEqual(radarCards.cards, [
      { id: '3', title: 'Later', description: 'Read the note', sentAt: 20 },
      {
        id: '1',
        title: 'Sent',
        description: 'Review the link',
        sentAt: 10,
        url: 'https://example.invalid/notes',
      },
    ]);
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
