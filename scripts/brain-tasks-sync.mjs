#!/usr/bin/env node
/**
 * 把主脑（cc）的任务台账同步进 Lody 机器信息的 `brainTasks` 键，监工看板顶部的「主脑」泳道读它。
 *
 * - 台账只读：默认 ~/cc/brain-tasks.json，格式 {updatedAt, tasks:[{id,title,status,owner,startedAt,updatedAt,note}]}
 * - 只在内容变化时写（按规范化后内容的 sha256 比较，上次写成功的指纹存在 --state 文件里）
 * - 写法和 wf-lody 写 wfBoard 一样：Lody 自带命令行（make_lody_cli.py 生成的副本）的
 *   `session put-room-meta <任一会话号> machine-<本机号> <patch.json> --json`
 * - --dry-run：只打印会写什么，不调命令行、不写状态文件
 *
 * 用法：node scripts/brain-tasks-sync.mjs [--dry-run] [--force] [--ledger 文件] [--state 文件]
 *        [--room machine-<id>] [--anchor <会话号>] [--cli index.js] [--helper Lody Helper 路径]
 *        [--radar-db radar.db]
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRadarCards } from './export-mobile-radar-cards.mjs';

export const META_KEY = 'brainTasks';
export const MAX_TASKS = 60;
const TITLE_MAX = 120;
const NOTE_MAX = 300;
const FIELDS = ['id', 'title', 'status', 'owner', 'startedAt', 'updatedAt', 'note'];

function clip(v, max) {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  if (!s) return undefined;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function timeOf(iso) {
  const t = typeof iso === 'string' ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : 0;
}

/** 规范化台账：只留已知字段、截断过长文字、去重；任务太多时先留未完成的，再留最近完成的。格式不对抛错。 */
export function normalizeLedger(raw) {
  const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.tasks)) {
    throw new Error('台账格式不对：需要 {updatedAt, tasks: [...]}');
  }
  const seen = new Set();
  const tasks = [];
  for (const item of value.tasks) {
    if (!item || typeof item !== 'object') continue;
    const id = clip(item.id, 80);
    const title = clip(item.title, TITLE_MAX);
    if (!id || !title || seen.has(id)) continue;
    seen.add(id);
    const t = {
      id,
      title,
      status: clip(item.status, 20) ?? '进行中',
      owner: clip(item.owner, 40),
      startedAt: clip(item.startedAt, 40),
      updatedAt: clip(item.updatedAt, 40),
      note: clip(item.note, NOTE_MAX),
    };
    const out = {};
    for (const k of FIELDS) if (t[k] !== undefined) out[k] = t[k];
    tasks.push(out);
  }
  let kept = tasks;
  if (tasks.length > MAX_TASKS) {
    const open = tasks.filter((t) => t.status !== '已完成');
    const done = tasks
      .filter((t) => t.status === '已完成')
      .sort((a, b) => timeOf(b.updatedAt ?? b.startedAt) - timeOf(a.updatedAt ?? a.startedAt));
    const keep = new Set([...open, ...done].slice(0, MAX_TASKS));
    kept = tasks.filter((t) => keep.has(t)); // 保持台账原顺序
  }
  const updatedAt = clip(value.updatedAt, 40);
  return updatedAt ? { updatedAt, tasks: kept } : { tasks: kept };
}

/** 规范化内容的指纹（不含写入时间 at），用来判断要不要写。 */
export function ledgerKey(normalized) {
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

/**
 * 台账内容没变就不重写。雷达读成功则例外：即使卡片仍是空的，也要写下这次同步时间。
 * 首页停更看的是 radarCards.at，不看最新一条消息。跳过这次写入会把钟停在上次发布。
 */
export function planWrite({ normalized, radarCards, state, force = false, now = Date.now() }) {
  const brainKey = ledgerKey(normalized);
  const key = radarCards === undefined ? brainKey : ledgerKey({ normalized, radarCards });
  // 上次成功同步的 key 含雷达快照。这次队列读失败时，台账没变就不能当成新内容。
  const sameBrain =
    !!state && (state.key === key || state.key === brainKey || state.brainKey === brainKey);
  const contentChanged = force || !state || !sameBrain;
  const changed = contentChanged || radarCards !== undefined;
  const patch = { [META_KEY]: { ...normalized, at: now } };
  if (radarCards !== undefined) patch.radarCards = { at: now, cards: radarCards };
  return { changed, key, brainKey, patch };
}

export function parseArgs(argv) {
  const home = homedir();
  const opts = {
    dryRun: false,
    force: false,
    ledger: path.join(home, 'cc', 'brain-tasks.json'),
    state: path.join(home, 'cc', 'wf-lody', 'brain-tasks-sync.state.json'),
    room: undefined,
    anchor: process.env.BRAIN_TASKS_ANCHOR || undefined,
    cli: path.join(home, 'cc', 'wf-lody', 'lody-cli', 'index.js'),
    helper:
      '/Applications/Lody OSS.app/Contents/Frameworks/Lody OSS Helper.app/Contents/MacOS/Lody OSS Helper',
    lodyHome: path.join(home, '.lody-oss'),
  };
  const valued = {
    '--ledger': 'ledger',
    '--state': 'state',
    '--room': 'room',
    '--anchor': 'anchor',
    '--cli': 'cli',
    '--helper': 'helper',
    '--lody-home': 'lodyHome',
    '--radar-db': 'radarDb',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--force') opts.force = true;
    else if (valued[a]) {
      const v = argv[i + 1];
      if (!v) throw new Error(`${a} 需要一个值`);
      opts[valued[a]] = v;
      i += 1;
    } else throw new Error(`不认识的参数 ${a}`);
  }
  return opts;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, data) {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 1)}\n`);
  renameSync(tmp, file);
}

function machineRoom(lodyHome) {
  const id = readFileSync(path.join(lodyHome, 'machine-id'), 'utf8').trim();
  if (!id) throw new Error('读不到本机 machine-id');
  return `machine-${id}`;
}

function cliEnv(lodyHome) {
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  const cfg = readJson(path.join(lodyHome, 'self-hosted-config.json'), {});
  const origin = cfg && typeof cfg.controlOrigin === 'string' ? cfg.controlOrigin : '';
  // 设了才写进自建服务器（网页、手机和别的机器才看得到）；不设只写本机库
  if (origin.startsWith('https://')) env.LODY_OSS_CONTROL_URL = origin.replace(/\/+$/, '');
  return env;
}

function runCli(opts, args) {
  const r = spawnSync(opts.helper, [opts.cli, 'session', ...args, '--json'], {
    env: cliEnv(opts.lodyHome),
    encoding: 'utf8',
    timeout: 300_000,
  });
  const line = (r.stdout || '').split('\n').find((l) => l.startsWith('{"ok"'));
  return line
    ? JSON.parse(line)
    : { ok: false, error: `rc=${r.status} ${(r.stderr || '').slice(-200)}` };
}

function pickAnchor(opts) {
  if (opts.anchor) return opts.anchor;
  const listed = runCli(opts, ['list']);
  const first =
    listed.ok && Array.isArray(listed.sessions)
      ? listed.sessions.find((s) => s && s.id)
      : undefined;
  if (!first) throw new Error('找不到可用的会话号（--anchor 或 BRAIN_TASKS_ANCHOR 指定一个）');
  return first.id;
}

export function summarize(normalized) {
  const counts = {};
  for (const t of normalized.tasks) counts[t.status] = (counts[t.status] ?? 0) + 1;
  return { updatedAt: normalized.updatedAt, tasks: normalized.tasks.length, counts };
}

export function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const normalized = normalizeLedger(readFileSync(opts.ledger, 'utf8'));
  let radarCards;
  if (opts.radarDb) {
    try {
      radarCards = readRadarCards(opts.radarDb, Date.now(), { fetchDm: true }).radarCards.cards;
    } catch {
      // 队列读不到或解析不了时，不能把「最近同步」写成现在。
      radarCards = undefined;
    }
  }
  const state = readJson(opts.state, null);
  const plan = planWrite({ normalized, radarCards, state, force: opts.force });
  let room = opts.room;
  if (!room) {
    try {
      room = machineRoom(opts.lodyHome);
    } catch {
      room = undefined;
    }
  }
  const base = {
    key: META_KEY,
    room: room ?? '(未知)',
    changed: plan.changed,
    fingerprint: plan.key.slice(0, 12),
    ...summarize(normalized),
  };
  if (opts.dryRun) {
    const patchBytes = Buffer.byteLength(JSON.stringify(plan.patch));
    console.log(
      JSON.stringify(
        { ok: true, dryRun: true, wouldWrite: plan.changed, patchBytes, ...base },
        null,
        1
      )
    );
    console.log(JSON.stringify(plan.patch, null, 1));
    return 0;
  }
  if (!plan.changed) {
    console.log(JSON.stringify({ ok: true, wrote: false, ...base }));
    return 0;
  }
  if (!room) throw new Error('读不到本机 machine-id，用 --room machine-<id> 指定');
  if (!existsSync(opts.cli))
    throw new Error(`没有 Lody 命令行副本 ${opts.cli}（先跑 make_lody_cli.py）`);
  const anchor = pickAnchor(opts);
  const dir = mkdtempSync(path.join(tmpdir(), 'brain-tasks-'));
  try {
    const patchFile = path.join(dir, 'patch.json');
    writeFileSync(patchFile, JSON.stringify(plan.patch));
    const r = runCli(opts, ['put-room-meta', anchor, room, patchFile]);
    if (!r.ok) {
      console.error(
        JSON.stringify({ ok: false, wrote: false, ...base, error: r.error ?? 'put-room-meta 失败' })
      );
      return 1;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  writeJsonAtomic(opts.state, {
    key: plan.key,
    brainKey: plan.brainKey,
    at: plan.patch[META_KEY].at,
    room,
  });
  console.log(JSON.stringify({ ok: true, wrote: true, ...base }));
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (e) {
    console.error(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    process.exitCode = 1;
  }
}
