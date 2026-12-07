import { useEffect } from 'react';
import type { BrainTask } from '@/components/jiangong/brain-tasks';
import { loadSessionDetail } from '@/lib/workspace-deferred-modules';

/**
 * 监工页、侧栏的主脑入口点了就进会话。入口页在空闲时把会话路由的懒加载
 * 分块（未压缩约 500KB）拉热，点击后不再等取回和解析。实际加载委托
 * workspace-deferred-modules 的 loadSessionDetail：与路由共用同一个
 * deferred() 实例，浏览器按 URL 缓存模块，两边命中同一分块、同一重试语义。
 */

let scheduled = false;
let started = false;

function startSessionDetailPreload() {
  if (started) return;
  started = true;
  void loadSessionDetail({ prefetch: true }).catch(() => undefined);
}

export function preloadSessionDetail({ visible = false } = {}): void {
  if (typeof window === 'undefined' || started) return;
  if (visible) {
    startSessionDetailPreload();
    return;
  }
  if (scheduled) return;
  scheduled = true;
  const idle = (
    window as Window & {
      requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
    }
  ).requestIdleCallback;
  if (idle) idle(startSessionDetailPreload, { timeout: 2000 });
  else window.setTimeout(startSessionDetailPreload, 200);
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
