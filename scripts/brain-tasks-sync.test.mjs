import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  MAX_TASKS,
  ledgerKey,
  main,
  normalizeLedger,
  parseArgs,
  planWrite,
} from './brain-tasks-sync.mjs';

const ledger = {
  updatedAt: '2026-11-30T17:05:00+08:00',
  extra: 'dropped',
  tasks: [
    { id: 'a', title: '  监工行  ', status: '进行中', owner: 'g', note: 'n', secret: 'x' },
    { id: 'a', title: 'dup' },
    { id: 'b' },
    null,
    { id: 'c', title: '等点头', status: '等长官', updatedAt: '2026-11-30T16:58:00+08:00' },
  ],
};

void test('normalizeLedger keeps known fields only, trims, dedupes and defaults status', () => {
  const n = normalizeLedger(JSON.stringify(ledger));
  assert.deepEqual(n, {
    updatedAt: '2026-11-30T17:05:00+08:00',
    tasks: [
      { id: 'a', title: '监工行', status: '进行中', owner: 'g', note: 'n' },
      { id: 'c', title: '等点头', status: '等长官', updatedAt: '2026-11-30T16:58:00+08:00' },
    ],
  });
  assert.equal(normalizeLedger({ tasks: [{ id: 'x', title: 't' }] }).tasks[0].status, '进行中');
});

void test('normalizeLedger rejects bad ledgers and clips long text', () => {
  assert.throws(() => normalizeLedger('nope'));
  assert.throws(() => normalizeLedger({ tasks: {} }));
  assert.throws(() => normalizeLedger([]));
  const n = normalizeLedger({
    tasks: [{ id: 'x', title: 't'.repeat(500), note: 'n'.repeat(1000) }],
  });
  assert.ok(n.tasks[0].title.length <= 120 && n.tasks[0].title.endsWith('…'));
  assert.ok(n.tasks[0].note.length <= 300);
});

void test('normalizeLedger caps the list, keeping open tasks and the newest done ones in ledger order', () => {
  const tasks = [];
  for (let i = 0; i < MAX_TASKS + 10; i += 1) {
    tasks.push({
      id: `d${i}`,
      title: 't',
      status: '已完成',
      updatedAt: new Date(2026, 0, 1, 0, i).toISOString(),
    });
  }
  tasks.push({ id: 'open', title: 't', status: '进行中' });
  const n = normalizeLedger({ tasks });
  assert.equal(n.tasks.length, MAX_TASKS);
  assert.ok(n.tasks.some((t) => t.id === 'open'));
  assert.ok(!n.tasks.some((t) => t.id === 'd0'));
  assert.ok(n.tasks.some((t) => t.id === `d${MAX_TASKS + 9}`));
  assert.equal(n.tasks.at(-1).id, 'open');
});

void test('planWrite writes only when content changed (or forced)', () => {
  const n = normalizeLedger(ledger);
  const first = planWrite({ normalized: n, state: null, now: 5 });
  assert.equal(first.changed, true);
  assert.deepEqual(first.patch, { brainTasks: { ...n, at: 5 } });
  const same = planWrite({
    normalized: normalizeLedger(ledger),
    state: { key: first.key },
    now: 9,
  });
  assert.equal(same.changed, false);
  assert.equal(planWrite({ normalized: n, state: { key: first.key }, force: true }).changed, true);
  const edited = normalizeLedger({
    ...ledger,
    tasks: [{ id: 'a', title: '监工行', status: '已完成' }],
  });
  assert.equal(planWrite({ normalized: edited, state: { key: first.key } }).changed, true);
  assert.notEqual(ledgerKey(edited), first.key);
});

void test('planWrite refreshes the radar sync clock when the same empty feed is read again', () => {
  const n = normalizeLedger(ledger);
  const first = planWrite({ normalized: n, radarCards: [], state: null, now: 17_05 });
  assert.equal(first.changed, true);
  assert.equal(first.patch.radarCards.at, 17_05);
  assert.deepEqual(first.patch.radarCards.cards, []);
  const again = planWrite({ normalized: n, radarCards: [], state: { key: first.key }, now: 20_05 });
  assert.equal(again.changed, true);
  assert.equal(again.key, first.key);
  assert.equal(again.patch.radarCards.at, 20_05);
  assert.deepEqual(again.patch.radarCards.cards, []);
});

void test('a broken radar queue does not refresh the sync clock', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'brain-sync-broken-'));
  try {
    const ledgerFile = path.join(dir, 'ledger.json');
    const stateFile = path.join(dir, 'state.json');
    const radarDb = path.join(dir, 'radar.db');
    const normalized = normalizeLedger(ledger);
    const synced = planWrite({ normalized, radarCards: [], state: null, now: 1_000 });
    writeFileSync(ledgerFile, JSON.stringify(ledger));
    writeFileSync(
      stateFile,
      JSON.stringify({ key: synced.key, brainKey: synced.brainKey, at: 1_000 })
    );
    const db = new DatabaseSync(radarDb);
    try {
      db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT)');
      db.prepare('INSERT INTO settings(key, value) VALUES (?, ?)').run('filter:queue', '{broken');
    } finally {
      db.close();
    }
    const logs = [];
    const orig = console.log;
    console.log = (line) => logs.push(String(line));
    let rc;
    try {
      rc = main([
        '--dry-run',
        '--ledger',
        ledgerFile,
        '--state',
        stateFile,
        '--radar-db',
        radarDb,
        '--room',
        'machine-test',
        '--cli',
        path.join(dir, 'missing.js'),
        '--helper',
        path.join(dir, 'missing-helper'),
      ]);
    } finally {
      console.log = orig;
    }
    assert.equal(rc, 0);
    const head = JSON.parse(logs[0]);
    assert.equal(head.wouldWrite, false);
    assert.equal(JSON.parse(logs[1]).radarCards, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('a radar queue that is not an array does not refresh the sync clock', () => {
  for (const value of ['{}', 'null', '"not-a-queue"']) {
    const dir = mkdtempSync(path.join(tmpdir(), 'brain-sync-not-array-'));
    try {
      const ledgerFile = path.join(dir, 'ledger.json');
      const stateFile = path.join(dir, 'state.json');
      const radarDb = path.join(dir, 'radar.db');
      const normalized = normalizeLedger(ledger);
      const synced = planWrite({ normalized, radarCards: [], state: null, now: 1_000 });
      writeFileSync(ledgerFile, JSON.stringify(ledger));
      writeFileSync(
        stateFile,
        JSON.stringify({ key: synced.key, brainKey: synced.brainKey, at: 1_000 })
      );
      const db = new DatabaseSync(radarDb);
      try {
        db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT)');
        db.prepare('INSERT INTO settings(key, value) VALUES (?, ?)').run('filter:queue', value);
      } finally {
        db.close();
      }
      const logs = [];
      const orig = console.log;
      console.log = (line) => logs.push(String(line));
      let rc;
      try {
        rc = main([
          '--dry-run',
          '--ledger',
          ledgerFile,
          '--state',
          stateFile,
          '--radar-db',
          radarDb,
          '--room',
          'machine-test',
          '--cli',
          path.join(dir, 'missing.js'),
          '--helper',
          path.join(dir, 'missing-helper'),
        ]);
      } finally {
        console.log = orig;
      }
      assert.equal(rc, 0, value);
      const head = JSON.parse(logs[0]);
      assert.equal(head.wouldWrite, false, value);
      assert.equal(JSON.parse(logs[1]).radarCards, undefined, value);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

void test('parseArgs reads flags and rejects unknown ones', () => {
  const o = parseArgs(['--dry-run', '--ledger', '/x.json', '--room', 'machine-1']);
  assert.equal(o.dryRun, true);
  assert.equal(o.ledger, '/x.json');
  assert.equal(o.room, 'machine-1');
  assert.throws(() => parseArgs(['--bogus']));
  assert.throws(() => parseArgs(['--ledger']));
});

void test('main --dry-run prints the plan and touches neither the CLI nor the state file', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'brain-sync-test-'));
  try {
    const ledgerFile = path.join(dir, 'ledger.json');
    const stateFile = path.join(dir, 'state.json');
    writeFileSync(ledgerFile, JSON.stringify(ledger));
    const logs = [];
    const orig = console.log;
    console.log = (s) => logs.push(String(s));
    let rc;
    try {
      rc = main([
        '--dry-run',
        '--ledger',
        ledgerFile,
        '--state',
        stateFile,
        '--room',
        'machine-test',
        '--cli',
        path.join(dir, 'missing.js'),
        '--helper',
        path.join(dir, 'missing-helper'),
      ]);
    } finally {
      console.log = orig;
    }
    assert.equal(rc, 0);
    const head = JSON.parse(logs[0]);
    assert.equal(head.dryRun, true);
    assert.equal(head.wouldWrite, true);
    assert.equal(head.room, 'machine-test');
    assert.equal(head.tasks, 2);
    assert.deepEqual(Object.keys(JSON.parse(logs[1])), ['brainTasks']);
    assert.equal(existsSync(stateFile), false);
    assert.equal(readFileSync(ledgerFile, 'utf8'), JSON.stringify(ledger));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
