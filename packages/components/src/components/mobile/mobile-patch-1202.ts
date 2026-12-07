import type { SessionId, SessionMeta } from '@lody/shared';
import { resolveMobileStartupSession } from '@/lib/main-brain-session';

export type MobileGreeting = {
  title: string;
};

const MOBILE_GREETING: Record<'morning' | 'noon' | 'afternoon' | 'evening', MobileGreeting> = {
  morning: { title: '早上好' },
  noon: { title: '中午好' },
  afternoon: { title: '下午好' },
  evening: { title: '晚上好' },
};

/** Hour is 0–23 in Asia/Shanghai. 11 belongs to 中午, 13 to 下午, 18 and 0–4 to 晚上. */
export function mobileGreeting(hour: number): MobileGreeting {
  const normalized = ((Math.floor(hour) % 24) + 24) % 24;
  if (normalized >= 5 && normalized < 11) return MOBILE_GREETING.morning;
  if (normalized >= 11 && normalized < 13) return MOBILE_GREETING.noon;
  if (normalized >= 13 && normalized < 18) return MOBILE_GREETING.afternoon;
  return MOBILE_GREETING.evening;
}

/** Wall-clock hour in Asia/Shanghai. Does not follow the device timezone. */
export function shanghaiHour(now: Date): number {
  const value = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    hourCycle: 'h23',
  })
    .formatToParts(now)
    .find((part) => part.type === 'hour')?.value;
  const hour = Number(value);
  if (!Number.isFinite(hour)) return 0;
  return hour === 24 ? 0 : hour;
}

/** A one-line hint while the link is down. Connected and still-connecting stay quiet. */
export function mobileLinkHint(
  state: string,
  labels?: { offline?: string; reconnecting?: string }
): string | null {
  if (state === 'offline') return labels?.offline ?? '已离线';
  if (state === 'reconnecting') return labels?.reconnecting ?? '正在重连…';
  return null;
}

const JIANGONG_STATUS: Record<string, string> = {
  run: '在跑',
  wait: '等你',
  warn: '没验全',
  bad: '没过',
  ok: '通过',
  off: '已停',
};

export function mobileJiangongStatus(tone: string): string {
  return JIANGONG_STATUS[tone] ?? JIANGONG_STATUS.off;
}

/**
 * Bottom「对话」opens the pinned 主脑 session. The conversation list stays
 * in the drawer, and is only used when no 主脑 or pinned session exists.
 */
export function openMobileChatTab({
  sessions,
  savedSessionId,
  openSession,
  showList,
}: {
  sessions: readonly SessionMeta[];
  savedSessionId: string | null;
  openSession: (sessionId: SessionId) => void;
  showList: () => void;
}): boolean {
  const target = resolveMobileStartupSession(sessions, savedSessionId);
  if (target) {
    openSession(target.id);
    return true;
  }
  showList();
  return false;
}
