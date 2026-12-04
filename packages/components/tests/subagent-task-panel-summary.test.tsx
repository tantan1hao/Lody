// @vitest-environment jsdom

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { MessageContent, SessionHistoryParsed, SessionId } from '@lody/shared';

import { buildChatVirtualRows } from '../src/components/ai-gui/view';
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

const repoRoot = join(process.cwd(), '../..');

type LayoutProbe = {
  scrollDistance: number;
  fiveScrollDistance: number;
  clientHeight: number;
  rem: number;
  available: number;
  need: number;
  summaryHeight: number;
  summaryWidth: number;
  legacyText: string;
  legacyWidth: number;
};

const visibleRowKinds = (finished: boolean, statuses: SubagentTask['status'][]): string[] => {
  const items: MessageContent[] = [
    ...statuses.map((status, index) => ({
      type: 'subagent_task' as const,
      taskId: `task-${index}`,
      status,
      actor: 'Claude task',
      description: '核对机器配置和当前端口占用情况',
    })),
    { type: 'text', text: '三台机器已经核对，以下是最新答复。' },
  ];
  const message = {
    id: `assistant-${finished ? 'done' : 'live'}`,
    role: 'assistant',
    finished,
    items,
  } as SessionHistoryParsed;
  return buildChatVirtualRows({
    items: [{ type: 'message', sessionId: 'audit' as SessionId, message }],
    lastAssistantMessageId: message.id,
    expansionVersion: 0,
  }).flatMap((row) =>
    row.type === 'assistant' && !row.isWorkedDetail
      ? [
          row.content.kind === 'content' && row.content.block.kind === 'content'
            ? `content:${row.content.block.entry.content.type}`
            : row.content.kind,
        ]
      : []
  );
};

const chromeBinary = (): string => {
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error('layout measurement needs Chrome or Chromium');
  return found;
};

const serveDist = (dir: string): Promise<{ url: string; close: () => void }> => {
  const types: Record<string, string> = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
  };
  const server = createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    const relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
    try {
      const body = readFileSync(join(dir, relative));
      const ext = relative.slice(relative.lastIndexOf('.'));
      response.writeHead(200, { 'content-type': types[ext] ?? 'application/octet-stream' });
      response.end(body);
    } catch {
      response.writeHead(404);
      response.end('missing');
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/`,
        close: () => server.close(),
      });
    });
  });
};

const dumpDom = (url: string, profile: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = spawn(
      chromeBinary(),
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--force-device-scale-factor=1',
        `--user-data-dir=${profile}`,
        '--window-size=390,844',
        '--virtual-time-budget=8000',
        '--dump-dom',
        url,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('close', (code) => {
      if (!stdout.includes('id="measure"')) {
        reject(new Error(`chrome exit ${code ?? 'null'}: ${stderr.slice(-2000)}`));
        return;
      }
      resolve(stdout);
    });
  });

const readProbe = (html: string): LayoutProbe => {
  const match = html.match(/<pre id="measure">([^<]*)<\/pre>/);
  if (!match?.[1]) throw new Error(`missing layout probe in ${html.slice(0, 500)}`);
  return JSON.parse(match[1]) as LayoutProbe;
};

describe('SubagentTaskPanel browser layout', () => {
  let probe: LayoutProbe;
  let closeServer: (() => void) | undefined;
  let scratch: string | undefined;

  beforeAll(async () => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'lody-subagent-panel-')));
    symlinkSync(join(repoRoot, 'packages/components/node_modules'), join(scratch, 'node_modules'));
    writeFileSync(
      join(scratch, 'index.html'),
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;width:390px"><div id="root"></div><pre id="measure"></pre><script type="module" src="./entry.tsx"></script></body></html>'
    );
    writeFileSync(
      join(scratch, 'entry.tsx'),
      `import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import zh from ${JSON.stringify(join(repoRoot, 'locales/zh_CN.json'))};
import { SubagentTaskPanel } from ${JSON.stringify(join(repoRoot, 'packages/components/src/components/ai-gui/subagent-task-panel.tsx'))};
import ${JSON.stringify(join(repoRoot, 'packages/components/src/tailwind/index.css'))};

await i18n.use(initReactI18next).init({
  lng: 'zh_CN',
  fallbackLng: 'zh_CN',
  keySeparator: false,
  interpolation: { escapeValue: false },
  resources: { zh_CN: { translation: zh } },
});

const row = (taskId, status, extra) => ({ type: 'subagent_task', taskId, status, isBackgrounded: true, ...extra });
const six = Array.from({ length: 6 }, (_, index) => row('s' + index, 'in_progress', {
  actor: 'ocx-grok-4-5',
  description: '核对远程工作目录中的文件校验值',
}));
const five = Array.from({ length: 5 }, (_, index) => row('n' + index, 'in_progress', {
  actor: 'ocx-grok-4-5',
  description: '短',
}));
const width = [row('w', 'in_progress', {
  actor: 'ocx-grok-4-5',
  description: '核对远程工作目录中的文件校验值',
})];
const legacy = [row('legacy', 'pending', { taskType: 'local_workflow' })];
const settled = [
  ...Array.from({ length: 5 }, (_, index) => row('d' + index, 'completed', { actor: 'ocx-grok-4-5', description: '已经做完的步骤' })),
  ...Array.from({ length: 2 }, (_, index) => row('f' + index, 'failed', { actor: 'Claude task', description: '失败步骤', error: '失败' })),
];

const Frame = ({ id, tasks }) => (
  <main id={id} className="mx-auto box-border max-w-3xl px-4 pt-5" style={{ width: 390 }}>
    <SubagentTaskPanel tasks={tasks} />
  </main>
);

flushSync(() => {
  createRoot(document.getElementById('root')).render(
  <>
    <Frame id="six" tasks={six} />
    <Frame id="five" tasks={five} />
    <Frame id="width" tasks={width} />
    <Frame id="legacy" tasks={legacy} />
    <Frame id="settled" tasks={settled} />
  </>
  );
});

const publish = () => {
  const slot = document.getElementById('measure');
  if (!slot) return;
  const list = document.querySelector('#six [data-testid="subagent-task-active-list"]');
  const fiveList = document.querySelector('#five [data-testid="subagent-task-active-list"]');
  const label = document.querySelector('#width [data-testid="subagent-task-description"]');
  const summary = document.querySelector('#settled [data-testid="subagent-task-summary"]');
  const actor = document.querySelector('#legacy [data-testid="subagent-task-actor"]');
  if (!(list instanceof HTMLElement) || !(fiveList instanceof HTMLElement) || !(label instanceof HTMLElement) || !(summary instanceof HTMLElement) || !(actor instanceof HTMLElement) || !label.firstChild) {
    slot.textContent = JSON.stringify({ error: 'nodes missing' });
    return;
  }
  const style = getComputedStyle(label);
  const range = document.createRange();
  range.setStart(label.firstChild, 0);
  range.setEnd(label.firstChild, 14);
  const canvas = document.createElement('canvas').getContext('2d');
  if (!canvas || !label.parentElement) {
    slot.textContent = JSON.stringify({ error: 'canvas missing' });
    return;
  }
  canvas.font = [style.fontWeight, style.fontSize, style.fontFamily].join(' ');
  const rowRight = label.parentElement.getBoundingClientRect().right;
  const labelBox = label.getBoundingClientRect();
  const available = Math.min(labelBox.width, rowRight - labelBox.left);
  const need = range.getBoundingClientRect().width + (label.scrollWidth > label.clientWidth ? canvas.measureText('…').width : 0);
  const summaryBox = summary.getBoundingClientRect();
  const actorBox = actor.getBoundingClientRect();
  const probe = {
    scrollDistance: list.scrollHeight - list.clientHeight,
    fiveScrollDistance: fiveList.scrollHeight - fiveList.clientHeight,
    clientHeight: list.clientHeight,
    rem: parseFloat(getComputedStyle(document.documentElement).fontSize),
    available,
    need,
    summaryHeight: summaryBox.height,
    summaryWidth: summaryBox.width,
    legacyText: actor.textContent ?? '',
    legacyWidth: actorBox.width,
  };
  slot.textContent = JSON.stringify(probe);
};

publish();
`
    );
    writeFileSync(
      join(scratch, 'build.mjs'),
      `import { build } from 'vite';
import tailwindcss from '@tailwindcss/vite';
await build({
  configFile: false,
  root: ${JSON.stringify(scratch)},
  cacheDir: ${JSON.stringify(join(scratch, '.cache'))},
  plugins: [tailwindcss()],
  esbuild: { jsx: 'automatic' },
  resolve: { alias: { '@': ${JSON.stringify(join(repoRoot, 'packages/components/src'))} } },
  server: { fs: { allow: [${JSON.stringify(repoRoot)}, ${JSON.stringify(scratch)}] } },
  build: { target: 'esnext', outDir: ${JSON.stringify(join(scratch, 'dist'))}, emptyOutDir: true },
  logLevel: 'warn',
});
`
    );
    await new Promise<void>((resolve, reject) => {
      const child = spawn('node', ['build.mjs'], {
        cwd: scratch,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(stderr.slice(-4000) || `vite build exited ${code ?? 'null'}`));
      });
    });
    const served = await serveDist(join(scratch, 'dist'));
    closeServer = served.close;
    probe = readProbe(await dumpDom(served.url, join(scratch, 'chrome')));
  }, 180000);

  afterAll(() => {
    closeServer?.();
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  });

  it('超过 5 行时列表能滚动，并且高度不超过 12rem', () => {
    expect(probe.scrollDistance).toBeGreaterThan(0);
    expect(probe.fiveScrollDistance).toBe(0);
    expect(probe.clientHeight).toBeLessThanOrEqual(12 * probe.rem);
  });

  it('390 宽下描述至少露出 14 个完整的字', () => {
    expect(probe.available + 0.1).toBeGreaterThanOrEqual(probe.need);
    expect(probe.need).toBeGreaterThan(0);
  });

  it('答复结束后默认视图仍保留有高度的任务摘要行', () => {
    for (const statuses of [
      ['in_progress', 'pending', 'in_progress', 'failed', 'failed', 'completed', 'completed'],
      ['completed', 'completed', 'completed', 'failed', 'failed', 'completed', 'completed'],
    ] as const) {
      const visible = visibleRowKinds(true, [...statuses]);
      expect(visible).toContain('content:text');
      expect(visible).toContain('subagent_tasks');
    }
    expect(probe.summaryHeight).toBeGreaterThan(0);
    expect(probe.summaryWidth).toBeGreaterThan(0);
  });

  it('只带 local_workflow 的旧记录回退显示「任务」', () => {
    expect(probe.legacyText).toBe('任务');
    expect(probe.legacyWidth).toBeGreaterThan(0);
  });
});
