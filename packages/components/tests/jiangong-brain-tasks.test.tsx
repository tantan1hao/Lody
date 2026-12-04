import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Provider, createStore } from 'jotai';
import { machineMetaCacheAtom } from '../src/atoms/doc-meta';
import { BrainLane } from '../src/components/jiangong/brain-lane';
import {
  countBrainTasks,
  fmtBrainTime,
  parseBrainTasks,
  pickBrainTasks,
  sortBrainTasks,
} from '../src/components/jiangong/brain-tasks';

const ledger = {
  updatedAt: '2026-11-30T17:05:00+08:00',
  tasks: [
    { id: 'done', title: '已经做完', status: '已完成', owner: 'g', updatedAt: '2026-11-30T17:00:00+08:00' },
    { id: 'run-old', title: '旧的在跑', status: '进行中', updatedAt: '2026-11-30T16:00:00+08:00' },
    { id: 'wait', title: '等点头', status: '等长官', updatedAt: '2026-11-30T15:00:00+08:00', note: '要长官点审批卡' },
    { id: 'run-new', title: '新的在跑', status: '进行中', updatedAt: '2026-11-30T16:58:00+08:00' },
  ],
};

describe('parseBrainTasks', () => {
  it('parses the ledger object and JSON string forms', () => {
    const a = parseBrainTasks(ledger);
    const b = parseBrainTasks(JSON.stringify(ledger));
    expect(a?.tasks.map((t) => t.id)).toEqual(['wait', 'run-new', 'run-old', 'done']);
    expect(b).toEqual(a);
    expect(a?.updatedAt).toBe('2026-11-30T17:05:00+08:00');
  });

  it('rejects non-ledgers and skips broken or duplicate tasks', () => {
    expect(parseBrainTasks(undefined)).toBeNull();
    expect(parseBrainTasks('not json')).toBeNull();
    expect(parseBrainTasks({ tasks: 'x' })).toBeNull();
    expect(parseBrainTasks([])).toBeNull();
    const r = parseBrainTasks({
      tasks: [null, { id: 'a' }, { title: 'no id' }, { id: 'a', title: 'A' }, { id: 'a', title: 'dup' }, { id: 'b', title: 'B' }],
    });
    expect(r?.tasks.map((t) => [t.id, t.title, t.status])).toEqual([
      ['a', 'A', '进行中'],
      ['b', 'B', '进行中'],
    ]);
  });
});

describe('sortBrainTasks', () => {
  it('orders 等长官 → 进行中 → unknown → 已完成, newest first inside a status', () => {
    const out = sortBrainTasks([
      { id: '1', title: 'x', status: '已完成' },
      { id: '2', title: 'x', status: '暂停' },
      { id: '3', title: 'x', status: '进行中', updatedAt: '2026-11-30T10:00:00+08:00' },
      { id: '4', title: 'x', status: '进行中', updatedAt: '2026-11-30T11:00:00+08:00' },
      { id: '5', title: 'x', status: '等长官' },
    ]);
    expect(out.map((t) => t.id)).toEqual(['5', '4', '3', '2', '1']);
  });
});

describe('pickBrainTasks', () => {
  it('returns null when no machine carries brainTasks', () => {
    expect(pickBrainTasks([{ id: 'm1', wfBoard: {} }, null])).toBeNull();
  });

  it('picks the newest copy across machines and remembers the machine', () => {
    const older = { ...ledger, at: 1000 };
    const newer = { ...ledger, at: Date.parse('2026-11-30T18:00:00+08:00'), tasks: [] };
    const r = pickBrainTasks([
      { id: 'm1', brainTasks: older },
      { id: 'm2', brainTasks: newer },
    ]);
    expect(r?.machineId).toBe('m2');
    expect(r?.tasks).toEqual([]);
  });
});

describe('countBrainTasks / fmtBrainTime', () => {
  it('counts the three states', () => {
    expect(countBrainTasks(parseBrainTasks(ledger)!.tasks)).toEqual({ 等长官: 1, 进行中: 2, 已完成: 1 });
  });

  it('formats same-day as HH:mm and other days with the date', () => {
    const now = new Date(2026, 10, 30, 18, 0);
    expect(fmtBrainTime(new Date(2026, 10, 30, 17, 5).toISOString(), now)).toBe('17:05');
    expect(fmtBrainTime(new Date(2026, 10, 29, 9, 7).toISOString(), now)).toBe('11-29 09:07');
    expect(fmtBrainTime(undefined, now)).toBe('');
    expect(fmtBrainTime('garbage', now)).toBe('');
  });
});

describe('BrainLane', () => {
  function render(machines: Record<string, unknown>, variant: 'board' | 'panel' = 'board') {
    const store = createStore();
    store.set(machineMetaCacheAtom, machines as never);
    return renderToStaticMarkup(
      <Provider store={store}>
        <BrainLane variant={variant} />
      </Provider>
    );
  }

  it('renders nothing without data', () => {
    expect(render({ 'machine-a': { id: 'a' } })).toBe('');
  });

  it('shows open tasks with state, title and note, and hides finished ones by default', () => {
    vi.setSystemTime(new Date('2026-11-30T17:15:00+08:00'));
    const html = render({ 'machine-a': { id: 'a', brainTasks: ledger } });
    vi.useRealTimers();
    expect(html).toContain('主脑');
    expect(html).toContain('等点头');
    expect(html).toContain('要长官点审批卡');
    expect(html).toContain('新的在跑');
    expect(html).toContain('1 等长官');
    expect(html).toContain('2 进行中');
    expect(html).toContain('已完成 (1)');
    expect(html).not.toContain('已经做完');
    expect(html.indexOf('等点头')).toBeLessThan(html.indexOf('新的在跑'));
  });

  it('shows an empty state when the ledger has no tasks', () => {
    expect(render({ 'machine-a': { id: 'a', brainTasks: { tasks: [] } } }, 'panel')).toContain('主脑暂无任务');
  });
});
