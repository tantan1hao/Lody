import { useEffect } from 'react';
import type { BrainTask } from '@/components/jiangong/brain-tasks';

/**
 * 会话路由的懒加载分块（未压缩约 500KB）。监工页、侧栏的主脑入口点了就进
 * 会话，入口页在空闲时把这个分块拉热，点击后不再等取回和解析。
 * 与路由共用同一个 import()，浏览器按 URL 缓存模块，两者命中同一分块。
 */
export const loadSessionDetail = () => import('@/components/sessions/session-detail');

let scheduled = false;

/** 每个页面进程只预热一次；空闲触发，不与入口页自己的启动抢主线程。 */
export function preloadSessionDetail(): void {
  if (scheduled) return;
  scheduled = true;
  const start = () => void loadSessionDetail();
  if (typeof window === 'undefined') return;
  const idle = (
    window as Window & {
      requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
    }
  ).requestIdleCallback;
  if (idle) idle(start, { timeout: 2000 });
  else window.setTimeout(start, 200);
}

/** 台账里有能直接进会话的事时预热会话路由。 */
export function usePreloadSessionDetailForTasks(
  tasks: readonly BrainTask[],
  hasSession: (sessionId: string) => boolean
): void {
  useEffect(() => {
    if (tasks.some((task) => task.sessionId && hasSession(task.sessionId))) {
      preloadSessionDetail();
    }
  }, [tasks, hasSession]);
}
