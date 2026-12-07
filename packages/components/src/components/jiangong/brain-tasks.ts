/**
 * 「主脑」任务线：主脑（cc）自己的任务台账，由主脑那台机器上的同步脚本
 * （scripts/brain-tasks-sync.mjs）写进机器信息的 `brainTasks` 键，监工看板顶部读出来展示。
 * 这里只放纯函数（解析、排序、挑最新一份），方便单测。
 */

export const BRAIN_TASKS_META_KEY = 'brainTasks';

export type BrainTaskStatus = '进行中' | '等长官' | '已完成';
export const BRAIN_TASK_STATUSES: readonly BrainTaskStatus[] = ['等长官', '进行中', '已完成'];

export type BrainTask = {
  id: string;
  title: string;
  /** 台账里的原样状态；不认识的状态原样保留，排在「进行中」后面、「已完成」前面 */
  status: string;
  /**
   * 12-07 起的可选字段：kind（result 一件结果 / ask 等长官回是或否 / digest 每晚汇总）、
   * sessionId（负责这件事的工人会话）、deadline（如「12-07 16:00」，上海时间）、
   * product（成品在哪）。旧台账没有这些字段，照常显示。
   */
  kind?: string;
  project?: string;
  round?: number;
  talk?: string;
  sessionId?: string;
  deadline?: string;
  product?: string;
  owner?: string;
  startedAt?: string;
  updatedAt?: string;
  note?: string;
};

export function resolveBrainOwnerSession(
  task: BrainTask,
  hasSession?: (sessionId: string) => boolean
): string | undefined {
  return task.sessionId && hasSession?.(task.sessionId) ? task.sessionId : undefined;
}

export type BrainTasksBoard = {
  /** 台账自己的更新时间（ISO 字符串） */
  updatedAt?: string;
  /** 同步脚本写入时间（毫秒） */
  at?: number;
  /** 写入的是哪台机器的机器信息 */
  machineId?: string;
  tasks: BrainTask[];
};

const STATUS_RANK: Record<string, number> = { 等长官: 0, 进行中: 1, 已完成: 3 };

export function brainStatusRank(status: string): number {
  return STATUS_RANK[status] ?? 2;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

export function brainRound(value: unknown): number | undefined {
  const round = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof round === 'number' && Number.isSafeInteger(round) && round >= 0 ? round : undefined;
}

export function timeOf(iso: string | undefined): number {
  if (!iso) return 0;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

/** 解析一份台账（对象或 JSON 字符串）。格式不对返回 null；单条坏数据跳过。 */
export function parseBrainTasks(raw: unknown): BrainTasksBoard | null {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (!Array.isArray(obj.tasks)) return null;
  const seen = new Set<string>();
  const tasks: BrainTask[] = [];
  for (const item of obj.tasks) {
    if (!item || typeof item !== 'object') continue;
    const t = item as Record<string, unknown>;
    const id = str(t.id) ? (t.id as string) : undefined;
    const title = str(t.title);
    if (!id || !title || seen.has(id)) continue;
    seen.add(id);
    tasks.push({
      id,
      title: t.title as string,
      status: str(t.status) ?? '进行中',
      kind: str(t.kind),
      project: str(t.project),
      round: brainRound(t.round),
      talk: typeof t.talk === 'string' ? t.talk : undefined,
      sessionId: str(t.sessionId),
      deadline: str(t.deadline),
      product: str(t.product),
      owner: str(t.owner),
      startedAt: str(t.startedAt),
      updatedAt: str(t.updatedAt),
      note: str(t.note) ? (t.note as string) : undefined,
    });
  }
  return {
    updatedAt: str(obj.updatedAt),
    at: typeof obj.at === 'number' && Number.isFinite(obj.at) ? obj.at : undefined,
    tasks: sortBrainTasks(tasks),
  };
}

/** 每晚汇总（kind=digest）排最后；其余等长官 → 进行中 → 其他 → 已完成；同一状态里最近更新的在前，再按 id 稳定排序。 */
export function sortBrainTasks(tasks: BrainTask[]): BrainTask[] {
  return [...tasks].sort((a, b) => {
    const digest = Number(a.kind === 'digest') - Number(b.kind === 'digest');
    if (digest) return digest;
    const r = brainStatusRank(a.status) - brainStatusRank(b.status);
    if (r) return r;
    const t = timeOf(b.updatedAt ?? b.startedAt) - timeOf(a.updatedAt ?? a.startedAt);
    if (t) return t;
    return a.id.localeCompare(b.id);
  });
}

/** 从所有机器信息里挑出最新的一份主脑台账；一台都没有返回 null。 */
export function pickBrainTasks(machines: Iterable<unknown>): BrainTasksBoard | null {
  let best: BrainTasksBoard | null = null;
  let bestKey = -1;
  for (const m of machines) {
    if (!m || typeof m !== 'object') continue;
    const meta = m as Record<string, unknown>;
    const parsed = parseBrainTasks(meta[BRAIN_TASKS_META_KEY]);
    if (!parsed) continue;
    const key = Math.max(parsed.at ?? 0, timeOf(parsed.updatedAt));
    if (key > bestKey) {
      bestKey = key;
      best = { ...parsed, machineId: typeof meta.id === 'string' ? meta.id : undefined };
    }
  }
  return best;
}

export function countBrainTasks(tasks: BrainTask[]): Record<BrainTaskStatus, number> {
  const out: Record<BrainTaskStatus, number> = { 等长官: 0, 进行中: 0, 已完成: 0 };
  for (const t of tasks) {
    if (t.kind === 'digest') continue;
    if (t.status === '等长官' || t.status === '进行中' || t.status === '已完成') out[t.status] += 1;
  }
  return out;
}

/**
 * 三处共用的一份主脑泳道计数：首页、侧栏、监工页顶上的「要你处理」「在跑」
 * 都以它为准。台账不存在、一条任务都没有或已过期（旧数据）时返回 null，
 * 调用方按旧逻辑显示。digest 不算「要你处理」也不算「在跑」。
 */
export type BrainLaneCounts = { needsYou: BrainTask[]; running: BrainTask[] };

export function brainLaneCounts(
  board: BrainTasksBoard | null,
  nowMs: number
): BrainLaneCounts | null {
  if (!board || board.tasks.length === 0) return null;
  if (brainLedgerStaleDays(board, nowMs) > 0) return null;
  return {
    needsYou: board.tasks.filter((t) => t.status === '等长官' && t.kind !== 'digest'),
    running: board.tasks.filter((t) => t.status === '进行中' && t.kind !== 'digest'),
  };
}

/**
 * 期限是「12-07 16:00」这类上海时间（也可能直接是 ISO）。年份没写时取离
 * 现在较近的那一年；解析不了返回 0，只影响排序不影响显示。
 */
export function brainDeadlineTime(deadline: string | undefined, now: Date): number {
  if (!deadline) return 0;
  const text = deadline.trim();
  // 只认 ISO 形式（2026-12-07…）才走 Date.parse：V8 会把「12-07 16:00」
  // 当成 2001 年的日期解析掉，必须先挡住。
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) {
    const parsed = Date.parse(text);
    if (Number.isFinite(parsed)) return parsed;
  }
  const match = /^(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})$/.exec(text);
  if (!match) return 0;
  const at = (year: number) =>
    new Date(
      year,
      Number(match[1]) - 1,
      Number(match[2]),
      Number(match[3]),
      Number(match[4])
    ).getTime();
  const candidates = [at(now.getFullYear()), at(now.getFullYear() + 1)].filter((t) =>
    Number.isFinite(t)
  );
  if (!candidates.length) return 0;
  return candidates.sort((a, b) => Math.abs(a - now.getTime()) - Math.abs(b - now.getTime()))[0];
}

/** 首页「要你处理」逐行列表的顺序：有期限的排最前（近的在前），其余保持台账顺序。 */
export function sortBrainNeedsYou(tasks: readonly BrainTask[], now: Date): BrainTask[] {
  const time = (t: BrainTask) => brainDeadlineTime(t.deadline, now) || Number.MAX_SAFE_INTEGER;
  return [...tasks].sort((a, b) => {
    const has = Number(Boolean(b.deadline)) - Number(Boolean(a.deadline));
    if (has) return has;
    if (a.deadline && b.deadline) return time(a) - time(b);
    return 0;
  });
}

/** 「17:05」（今天）或「11-29 17:05」（别的日子），按看的人本地时区。 */
export function fmtBrainTime(iso: string | undefined, now: Date): string {
  const t = timeOf(iso);
  if (!t) return '';
  const d = new Date(t);
  const pad = (n: number) => String(n).padStart(2, '0');
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  return sameDay ? hhmm : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm}`;
}

const DAY_MS = 86_400_000;

export function brainLedgerStaleDays(board: BrainTasksBoard | null, nowMs: number): number {
  const updatedAt = timeOf(board?.updatedAt) || board?.at || 0;
  const age = nowMs - updatedAt;
  if (updatedAt <= 0 || age <= DAY_MS) return 0;
  const calendarDay = (time: number) => {
    const date = new Date(time);
    return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  };
  return (calendarDay(nowMs) - calendarDay(updatedAt)) / DAY_MS;
}

export function brainTaskIsArchived(task: BrainTask, nowMs: number): boolean {
  const activity = timeOf(task.updatedAt) || timeOf(task.startedAt);
  return task.status === '已完成' && activity > 0 && nowMs - activity > DAY_MS;
}
