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
  owner?: string;
  startedAt?: string;
  updatedAt?: string;
  note?: string;
};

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
    const id = str(t.id);
    const title = str(t.title);
    if (!id || !title || seen.has(id)) continue;
    seen.add(id);
    tasks.push({
      id,
      title,
      status: str(t.status) ?? '进行中',
      owner: str(t.owner),
      startedAt: str(t.startedAt),
      updatedAt: str(t.updatedAt),
      note: str(t.note),
    });
  }
  return {
    updatedAt: str(obj.updatedAt),
    at: typeof obj.at === 'number' && Number.isFinite(obj.at) ? obj.at : undefined,
    tasks: sortBrainTasks(tasks),
  };
}

/** 等长官 → 进行中 → 其他 → 已完成；同一状态里最近更新的在前，再按 id 稳定排序。 */
export function sortBrainTasks(tasks: BrainTask[]): BrainTask[] {
  return [...tasks].sort((a, b) => {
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
    if (t.status === '等长官' || t.status === '进行中' || t.status === '已完成') out[t.status] += 1;
  }
  return out;
}

/** 「17:05」（今天）或「11-29 17:05」（别的日子），按看的人本地时区。 */
export function fmtBrainTime(iso: string | undefined, now: Date): string {
  const t = timeOf(iso);
  if (!t) return '';
  const d = new Date(t);
  const pad = (n: number) => String(n).padStart(2, '0');
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const sameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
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
