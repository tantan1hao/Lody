import type { SessionMeta } from '@lody/shared';
import { resolveMobileStartupSession } from '@/lib/main-brain-session';

export type MobileGreeting = {
  title: string;
  subtitle: string;
};

const MOBILE_GREETING: Record<'morning' | 'noon' | 'afternoon' | 'evening', MobileGreeting> = {
  morning: { title: '早上好', subtitle: '上午好，想聊点什么呢？' },
  noon: { title: '中午好', subtitle: '中午想聊点什么呢？' },
  afternoon: { title: '下午好', subtitle: '下午想聊点什么呢？' },
  evening: { title: '晚上好', subtitle: '今晚想聊点什么呢？' },
};

/** Hour is local 0–23. 11 belongs to 中午, 13 to 下午, 18 and 0–4 to 晚上. */
export function mobileGreeting(hour: number): MobileGreeting {
  const normalized = ((Math.floor(hour) % 24) + 24) % 24;
  if (normalized >= 5 && normalized < 11) return MOBILE_GREETING.morning;
  if (normalized >= 11 && normalized < 13) return MOBILE_GREETING.noon;
  if (normalized >= 13 && normalized < 18) return MOBILE_GREETING.afternoon;
  return MOBILE_GREETING.evening;
}

export const MOBILE_DRAWER_SEARCH_PLACEHOLDER = '搜索会话';

export function drawerSearchPlaceholder(isMobile: boolean, desktopPlaceholder: string): string {
  return isMobile ? MOBILE_DRAWER_SEARCH_PLACEHOLDER : desktopPlaceholder;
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
  openSession: (sessionId: string) => void;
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
