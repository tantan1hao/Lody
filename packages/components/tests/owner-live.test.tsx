// @vitest-environment jsdom

import { createInstance } from 'i18next';
import { createStore, Provider } from 'jotai';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import zhCN from '../../../locales/zh_CN.json';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import {
  BRAIN_RECEIPT_TIMEOUT,
  brainActivity,
  parseBrainLive,
  runningProjectTasks,
} from '../src/components/jiangong/brain-live';
import { BrainTaskDetail } from '../src/components/jiangong/brain-task-detail';
import { parseBrainTasks, type BrainTask } from '../src/components/jiangong/brain-tasks';
import { Dialog, DialogContent } from '../src/ui/dialog';

const now = new Date('2026-12-07T08:00:00Z');
const recent = '2026-12-07T07:57:00Z';
const task: BrainTask = {
  id: 'flow:alpha',
  title: 'Owner’s full task title',
  status: '进行中',
  owner: 'gpt-6.2-sol',
  updatedAt: '2026-12-07T07:10:00Z',
  startedAt: '2026-12-07T07:00:00Z',
  note: 'Original note\nSecond line',
};
const steeringTask = { ...task, talk: 'steer' };

it('keeps new fields and shows old ledger rows even without optional fields', () => {
  const rows = parseBrainTasks(
    JSON.stringify({
      tasks: [
        {
          ...task,
          id: 'flow:new',
          project: 'Lody',
          round: '2',
          talk: 'steer',
          kind: 'result',
          sessionId: 'external',
          product: '/tmp/a',
          deadline: '12-07 17:00',
        },
        { ...task, id: 'flow:number', round: 1 },
        task,
        { ...task, id: 'flow:bad-round', round: 2.5 },
      ],
    })
  )!.tasks;
  expect(rows.find((row) => row.id === 'flow:new')).toMatchObject({
    project: 'Lody',
    round: 2,
    talk: 'steer',
    kind: 'result',
    sessionId: 'external',
    product: '/tmp/a',
    deadline: '12-07 17:00',
  });
  expect(rows.find((row) => row.id === 'flow:number')?.round).toBe(1);
  expect(rows.find((row) => row.id === task.id)).toMatchObject(task);
  expect(rows.find((row) => row.id === task.id)?.round).toBeUndefined();
  expect(rows.find((row) => row.id === 'flow:bad-round')?.round).toBeUndefined();
});

it('parses optional live rows, preserving the last line as plain text and falling back to ledger activity', () => {
  for (const raw of [undefined, '', '{bad', '{}', '{"tasks":{"someone-else":{"round":1}}}']) {
    expect(parseBrainLive(raw).get(task.id)).toBeUndefined();
  }
  const live = parseBrainLive(
    JSON.stringify({
      tasks: {
        [task.id]: { round: 3, last: ' <b>Plain</b>\ntext', lastAt: recent },
        new: { round: 1 },
      },
    })
  );
  expect(live.get(task.id)).toEqual({ round: 3, last: ' <b>Plain</b>\ntext', lastAt: recent });
  expect(live.get('new')).toMatchObject({ round: 1 });
  expect(live.get('new')?.last).toBeUndefined();
  expect(brainActivity(task, live.get(task.id))).toBe(Date.parse(recent));
  expect(brainActivity(task, live.get('new'))).toBe(Date.parse(task.updatedAt!));
});

it('chooses only running results of the same project, ordered by the latest activity', () => {
  const alpha = { ...task, project: 'LoDy', kind: 'result' };
  const beta = { ...task, id: 'beta', project: 'lody', updatedAt: '2026-12-07T07:50:00Z' };
  const live = parseBrainLive(JSON.stringify({ tasks: { [task.id]: { lastAt: recent } } }));
  expect(
    runningProjectTasks(
      [
        beta,
        alpha,
        { ...beta, id: 'ask', kind: 'ask', updatedAt: now.toISOString() },
        { ...beta, id: 'digest', kind: 'digest', updatedAt: now.toISOString() },
        { ...beta, id: 'completed', status: '已完成', updatedAt: now.toISOString() },
        { ...beta, id: 'waiting', status: '等长官', updatedAt: now.toISOString() },
        { ...beta, id: 'other', project: 'Lody Tools', updatedAt: now.toISOString() },
      ],
      live,
      'LODY'
    ).map(({ id }) => id)
  ).toEqual([alpha.id, beta.id]);
});

const i18n = createInstance();
const store = createStore();
let container: HTMLElement;
let root: Root;
let commandMeta: Record<string, unknown>;
let writes: Array<{ room: string; patch: Record<string, unknown> }>;
let holdWrite: Promise<void> | undefined;

beforeEach(async () => {
  await i18n.init({
    lng: 'zh_CN',
    keySeparator: false,
    resources: { zh_CN: { translation: zhCN } },
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  vi.setSystemTime(now);
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  commandMeta = {};
  writes = [];
  holdWrite = undefined;
  store.set(runtimeAtom, {
    writer: {
      upsertDocMeta: async (room: string, patch: Record<string, unknown>) => {
        writes.push({ room, patch });
        await holdWrite;
        Object.assign(commandMeta, patch);
      },
    },
  } as unknown as WorkspaceRuntime);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function render(
  row = steeringTask,
  live?: { round?: number; last?: string; lastAt?: string }
) {
  await act(async () =>
    root.render(
      <I18nextProvider i18n={i18n}>
        <Provider store={store}>
          <Dialog open>
            <DialogContent aria-describedby={undefined}>
              <BrainTaskDetail
                task={row}
                machineId="test-machine"
                meta={{ ...commandMeta }}
                live={live}
                now={now}
              />
            </DialogContent>
          </Dialog>
        </Provider>
      </I18nextProvider>
    )
  );
}

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const text = () => dialog().textContent;
const input = () => dialog().querySelector('textarea')!;
const submit = () => dialog().querySelector<HTMLButtonElement>('button[type="submit"]')!;
const lastCommand = () => Object.keys(writes.at(-1)!.patch)[0];
async function typeDraft(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      input(),
      value
    );
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function send(value: string) {
  await typeDraft(value);
  await act(async () => submit().click());
  expect(text()).toContain('已发出，等执行机收下');
  return lastCommand().replace('brainCmd:', 'brainCmdDone:');
}

it('renders full fields, prioritizes the ledger round, and gates steering by talk and status', async () => {
  await render(
    { ...task, round: 2, product: '/verify/long-artifact', deadline: '12-07 17:00' },
    { round: 3, last: '<em>plain</em>', lastAt: recent }
  );
  expect(text()).toContain(task.title);
  expect(text()).toContain('第 2 轮');
  expect(text()).toContain(task.note);
  expect(text()).toContain('/verify/long-artifact');
  expect(text()).toContain('12-07 17:00');
  expect(text()).toContain('3 分钟前');
  expect(dialog().querySelector('[data-brain-last]')?.textContent).toBe('<em>plain</em>');
  expect(dialog().querySelector('em')).toBeNull();
  expect(dialog().querySelector('a')).toBeNull();
  expect(input()).toBeNull();
  expect(submit()).toBeNull();
  expect(text()).toContain('这件现在收不了带话');
  await render({ ...steeringTask, status: '已完成' });
  expect(input()).toBeNull();
  await render(task);
  expect(text()).toContain('已 50 分钟没有新动静');
  expect(text()).toContain('这一轮还没说话');
  expect(text()).not.toMatch(/轮次|期限|成品在哪|undefined|null|NaN|—/);
  await render(task, { round: 1 });
  expect(text()).toContain('第 1 轮');
});

it('rejects blank input and an immediate second click, then follows received and seen receipts', async () => {
  await render();
  await typeDraft('   ');
  expect(submit().disabled).toBe(true);
  expect(writes).toHaveLength(0);
  let finishWrite!: () => void;
  holdWrite = new Promise((resolve) => {
    finishWrite = resolve;
  });
  await typeDraft('  only once  ');
  await act(async () => {
    submit().click();
    submit().click();
    finishWrite();
  });
  expect(writes).toHaveLength(1);
  expect(writes[0].room).toBe('machine-test-machine');
  expect(JSON.parse(commandMeta[lastCommand()] as string)).toEqual({
    action: 'steer',
    task: task.id,
    text: 'only once',
    at: now.getTime(),
  });
  expect(text()).toContain('已发出，等执行机收下');
  expect(text()).not.toMatch(/执行机已收下|它看到了/);
  const receipt = lastCommand().replace('brainCmd:', 'brainCmdDone:');
  commandMeta[receipt] = JSON.stringify({ ok: true, seen: false, at: now.getTime() });
  await render();
  expect(text()).toContain('执行机已收下，它还没看到');
  expect(text()).not.toContain('它看到了');
  commandMeta[receipt] = JSON.stringify({ ok: true, seen: true, at: now.getTime() });
  await render();
  expect(text()).toContain('它看到了');
  expect(dialog().querySelector('[data-brain-receipt="seen"] time')?.getAttribute('datetime')).toBe(
    now.toISOString()
  );
});

it.each([false, true])('restores failed messages (received first: %s)', async (receivedFirst) => {
  await render();
  const receipt = await send('please try this');
  if (receivedFirst) {
    commandMeta[receipt] = JSON.stringify({ ok: true, seen: false });
    await render();
    expect(text()).toContain('执行机已收下，它还没看到');
  }
  commandMeta[receipt] = JSON.stringify({
    ok: false,
    seen: false,
    msg: 'This round has already ended',
  });
  await render();
  expect(text()).toContain('This round has already ended');
  expect(input().value).toBe('please try this');
  expect(text()).not.toContain('执行机已收下');
});

it('restores the message at three minutes without a receipt and accepts a later receipt', async () => {
  await render();
  const receipt = await send('retry me');
  await act(async () => vi.advanceTimersByTimeAsync(BRAIN_RECEIPT_TIMEOUT - 1));
  expect(text()).toContain('已发出，等执行机收下');
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(text()).toContain('还没有回执，可能没送到');
  expect(input().value).toBe('retry me');
  commandMeta[receipt] = JSON.stringify({ ok: true, seen: false });
  await render();
  expect(text()).toContain('执行机已收下，它还没看到');
  expect(text()).not.toContain('还没有回执');
});
