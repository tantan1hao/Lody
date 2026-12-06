import { brainRound, timeOf, type BrainTask } from './brain-tasks';

export type BrainLiveEntry = { round?: number; last?: string; lastAt?: string };
export type BrainLive = ReadonlyMap<string, BrainLiveEntry>;

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

function jsonRecord(raw: unknown) {
  if (typeof raw !== 'string' || !raw) return undefined;
  try {
    return record(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

export function parseBrainLive(raw: unknown): BrainLive {
  const tasks = record(jsonRecord(raw)?.tasks);
  const live = new Map<string, BrainLiveEntry>();
  for (const [id, value] of Object.entries(tasks ?? {})) {
    const entry = record(value);
    if (!entry) continue;
    live.set(id, {
      round: brainRound(entry.round),
      last: typeof entry.last === 'string' && entry.last.trim() ? entry.last : undefined,
      lastAt: typeof entry.lastAt === 'string' && timeOf(entry.lastAt) ? entry.lastAt : undefined,
    });
  }
  return live;
}

export function brainActivity(task: BrainTask, live?: BrainLiveEntry) {
  return Math.max(timeOf(task.updatedAt), timeOf(live?.lastAt));
}

export function runningProjectTasks(tasks: readonly BrainTask[], live: BrainLive, project: string) {
  const name = project.toLowerCase();
  return tasks
    .filter(
      (task) =>
        task.status === '进行中' &&
        (!task.kind || task.kind === 'result') &&
        task.project?.toLowerCase() === name
    )
    .sort((a, b) => brainActivity(b, live.get(b.id)) - brainActivity(a, live.get(a.id)));
}

export const BRAIN_COMMAND_PREFIX = 'brainCmd:';
export const BRAIN_RECEIPT_PREFIX = 'brainCmdDone:';
export const BRAIN_RECEIPT_TIMEOUT = 180_000;

export type BrainCommand = { action: 'steer'; task: string; text: string; at: number };
export type BrainReceipt =
  | { state: 'pending' | 'timeout' }
  | { state: 'received' | 'seen'; at?: number }
  | { state: 'failed'; reason?: string; at?: number };

function finiteTime(raw: unknown) {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 && raw <= 8.64e15
    ? raw
    : undefined;
}

export function brainReceipt(raw: unknown, sentAt: number, now: number): BrainReceipt {
  const receipt = jsonRecord(raw);
  const at = finiteTime(receipt?.at);
  if (receipt?.ok === false) {
    return {
      state: 'failed',
      reason: typeof receipt.msg === 'string' ? receipt.msg : undefined,
      at,
    };
  }
  if (receipt?.ok === true && typeof receipt.seen === 'boolean') {
    return { state: receipt.seen === true ? 'seen' : 'received', at };
  }
  return { state: now >= sentAt + BRAIN_RECEIPT_TIMEOUT ? 'timeout' : 'pending' };
}

export type RecentBrainCommand = { id: string; text: string; at: number };

export function recentBrainCommands(
  meta: Record<string, unknown> | undefined,
  task: string
): RecentBrainCommand[] {
  const commands: RecentBrainCommand[] = [];
  for (const [key, raw] of Object.entries(meta ?? {})) {
    if (!key.startsWith(BRAIN_COMMAND_PREFIX)) continue;
    const command = jsonRecord(raw);
    const at = finiteTime(command?.at);
    if (
      command?.action !== 'steer' ||
      command.task !== task ||
      typeof command.text !== 'string' ||
      !at
    )
      continue;
    commands.push({ id: key.slice(BRAIN_COMMAND_PREFIX.length), text: command.text, at });
  }
  return commands.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id)).slice(0, 3);
}
