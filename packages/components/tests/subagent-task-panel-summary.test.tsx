// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SubagentTaskPanel, type SubagentTask } from '../src/components/ai-gui/subagent-task-panel';
import { initI18n } from '../src/i18n';

const task = (
  overrides: Partial<SubagentTask> & Pick<SubagentTask, 'taskId' | 'status'>
): SubagentTask => ({
  type: 'subagent_task',
  ...overrides,
});

const mixedSeven = (): SubagentTask[] => [
  task({
    taskId: 'run-1',
    status: 'in_progress',
    actor: 'Claude task',
    description: '探测新机器的磁盘和端口占用情况',
    isBackgrounded: true,
  }),
  task({
    taskId: 'run-2',
    status: 'in_progress',
    actor: 'ocx-grok-4-5',
    description: '对照本地清单核对远端文件哈希',
    isBackgrounded: true,
  }),
  task({
    taskId: 'run-3',
    status: 'pending',
    taskType: 'local_bash',
    description: '等待队列里的构建命令开始',
    isBackgrounded: true,
  }),
  task({
    taskId: 'fail-1',
    status: 'failed',
    actor: 'Claude task',
    description: '拉取主机清单时连接中断',
    error: '连接中断',
    isBackgrounded: true,
  }),
  task({
    taskId: 'fail-2',
    status: 'failed',
    taskType: 'local_bash',
    description: '清理临时目录时权限不足',
    error: '权限不足',
    isBackgrounded: true,
  }),
  task({
    taskId: 'done-1',
    status: 'completed',
    actor: 'ocx-grok-4-5',
    description: '已完成的第一条不应默认出现',
    isBackgrounded: true,
  }),
  task({
    taskId: 'done-2',
    status: 'completed',
    actor: 'local_bash',
    description: '已完成的第二条不应默认出现',
    isBackgrounded: true,
  }),
];

describe('SubagentTaskPanel summary', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await initI18n('zh_CN');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const render = (tasks: readonly SubagentTask[]): void => {
    act(() => {
      root.render(<SubagentTaskPanel tasks={tasks} />);
    });
  };

  const summary = (): HTMLElement => {
    const node = container.querySelector('[data-testid="subagent-task-summary"]');
    if (!(node instanceof HTMLElement)) {
      throw new Error('missing summary');
    }
    return node;
  };

  const completedToggle = (): HTMLButtonElement => {
    const button = [...container.querySelectorAll('button')].find((node) =>
      (node.textContent ?? '').includes('已完成')
    );
    if (!(button instanceof HTMLButtonElement)) {
      throw new Error('missing completed toggle');
    }
    return button;
  };

  it('标题写出在跑、失败和完成的数量', () => {
    render(mixedSeven());
    expect(summary().textContent).toBe('后台 7 个：3 在跑 · 2 失败 · 2 完成');
  });

  it('默认只显示在跑和失败，已完成收成一行，点开后再收起', () => {
    render(mixedSeven());
    const text = container.textContent ?? '';
    expect(text).toContain('探测新机器的磁盘和端口占用情况');
    expect(text).toContain('拉取主机清单时连接中断');
    expect(text).toContain('已完成 2 个');
    expect(text).not.toContain('已完成的第一条不应默认出现');
    expect(text).not.toContain('已完成的第二条不应默认出现');

    act(() => {
      completedToggle().click();
    });
    expect(container.textContent).toContain('已完成的第一条不应默认出现');
    expect(container.textContent).toContain('已完成的第二条不应默认出现');

    act(() => {
      completedToggle().click();
    });
    expect(container.textContent).not.toContain('已完成的第一条不应默认出现');
  });

  it('在跑和失败超过 5 行时列表高度不超过 12rem', () => {
    const tasks = Array.from({ length: 6 }, (_, index) =>
      task({
        taskId: `run-${index}`,
        status: 'in_progress',
        actor: 'ocx-grok-4-5',
        description: `仍在运行的第 ${index + 1} 项检查`,
      })
    );
    render(tasks);
    const list = container.querySelector('[data-testid="subagent-task-active-list"]');
    expect(list?.className).toContain('max-h-[12rem]');
    expect(list?.className).toContain('overflow-y-auto');
  });

  it('全部结束且有失败时，标题换成结束语并使用警示色', () => {
    const tasks = [
      ...Array.from({ length: 5 }, (_, index) =>
        task({
          taskId: `done-${index}`,
          status: 'completed',
          actor: 'ocx-grok-4-5',
          description: `已经做完的步骤 ${index + 1}`,
        })
      ),
      ...Array.from({ length: 2 }, (_, index) =>
        task({
          taskId: `fail-${index}`,
          status: 'failed',
          actor: 'Claude task',
          description: `失败步骤 ${index + 1}`,
          error: '失败',
        })
      ),
    ];
    render(tasks);
    expect(summary().textContent).toBe('后台任务已全部结束：5 完成 · 2 失败');
    expect(summary().className).toContain('text-status-warning');
    expect(container.textContent).toContain('失败步骤 1');
    expect(container.textContent).not.toContain('已经做完的步骤 1');
  });

  it('全部成功结束时标题使用成功色', () => {
    render([
      task({
        taskId: 'done-1',
        status: 'completed',
        actor: 'ocx-grok-4-5',
        description: '只剩这一条完成记录',
      }),
    ]);
    expect(summary().textContent).toBe('后台任务已全部结束：1 完成');
    expect(summary().className).toContain('text-status-success');
  });

  it('actor 用中文短名，模型名保留，描述至少留出 14 字宽，不再显示后台徽标', () => {
    render(mixedSeven());
    const text = container.textContent ?? '';
    expect(text).toContain('子代理');
    expect(text).toContain('命令');
    expect(text).toContain('ocx-grok-4-5');
    expect(text).not.toContain('Claude task');
    expect(text).not.toContain('local_bash');
    expect(text).not.toContain('Background');

    const description = [...container.querySelectorAll('span')].find(
      (node) => node.textContent === '探测新机器的磁盘和端口占用情况'
    );
    expect(description?.className).toContain('min-w-[14em]');
    expect(container.querySelector('[data-testid="subagent-task-background"]')).toBeNull();
  });
});
