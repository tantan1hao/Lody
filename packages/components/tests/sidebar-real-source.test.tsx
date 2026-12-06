import type { SessionId, WfCardMeta } from '@lody/shared';
import {
  projectSidebarWfInput,
  projectWfRunsForSidebar,
  type WfRunResult,
} from '../../shared/src/wf-sidebar-projection';
import { describe, expect, it } from 'vitest';
import { groupSidebarWorthSeeing } from '../src/components/sidebar-worth-seeing';

/** result.json fields that decide status. Titles are the plain names the sync stores beside the run. */
const runs: WfRunResult[] = [
  { id: 'lody-1205-healcode', status: 'pass', accept: 'pass', finished: 1796493042, title: '自愈后保留原始错误码', project: 'Lody' },
  { id: 'lody-1205-healcode-rv', status: 'fail', accept: 'review', finished: 1796490062, project: 'Lody' },
  { id: 'lody-1205-healcode-rv2', status: 'fail', accept: 'review', finished: 1796495802, project: 'Lody' },
  { id: 'lody-1205-slownet', status: 'pass', accept: 'pass', finished: 1796493480, title: '弱网自动省流断网离线', project: 'Lody' },
  { id: 'lody-1205-slownet-rv', status: 'review_fail', accept: 'review', finished: 1796490093, project: 'Lody' },
  { id: 'lody-1205-slownet-rv2', status: 'fail', accept: 'review', finished: 1796496159, project: 'Lody' },
  { id: 'lody-1205-webver', status: 'pass', accept: 'pass', finished: 1796495331, title: '网页版显示版本号提交短号构建时间', project: 'Lody' },
  { id: 'lody-1205-webver-rv', status: 'fail', accept: 'review', finished: 1796492428, project: 'Lody' },
  { id: 'lody-1205-webver-rv2', status: 'stopped', accept: 'not_run', finished: 1796494819, project: 'Lody' },
  { id: 'lody-1205-webver-rv3', status: 'fail', accept: 'review', finished: 1796496677, project: 'Lody' },
  { id: 'lody-1205-idlecpu', status: 'pass', accept: 'pass', finished: 1796493644, title: '停掉空闲时的定时器和动画', project: 'Lody' },
  { id: 'lody-1205-idlecpu-rv', status: 'timeout', accept: 'not_run', finished: 1796496083, project: 'Lody' },
  { id: 'lody-1205-idlecpu-rv2', status: 'fail', accept: 'review', finished: 1796496993, project: 'Lody' },
];

const rulings = {
  'lody-1205-healcode-rv2': 'cc 裁决：判通过（3/3，结论行后粘了说明）。',
  'lody-1205-slownet-rv2':
    'cc 裁决：判通过（4/4，结论行后粘了说明）。已知小问题：手机停在主脑会话页时恢复网速 18 秒后状态条仍在 DOM，另列。',
  'lody-1205-webver-rv3': 'cc 裁决：判通过（3/3，结论行后粘了说明）。',
  'lody-1205-idlecpu-rv2': null,
};

const passed = ['自愈后保留原始错误码', '弱网自动省流断网离线', '网页版显示版本号提交短号构建时间'];
const failed = '停掉空闲时的定时器和动画';
const now = (1796496993 + 600) * 1000;

function titles(result: ReturnType<typeof groupSidebarWorthSeeing>, key: 'attention' | 'delivered') {
  return result[key].map((row) => row.title);
}

function session(wf: WfCardMeta) {
  const updatedAt = wf.updatedAt ?? 0;
  return {
    id: wf.card as SessionId,
    title: wf.title ?? wf.card,
    wf,
    createdAt: new Date(updatedAt * 1000).toISOString(),
    lastMessageAt: updatedAt * 1000,
  };
}

/** Same runs with the recorded status left as-is. No ruling is applied. */
function recordedCard(run: WfRunResult): WfCardMeta {
  const review = run.accept === 'review' || /-rv\d*$/i.test(run.id);
  const parent = review ? run.id.replace(/-rv\d*$/i, '') : '';
  const status = run.status ?? '';
  const tone =
    status === 'pass' ? 'ok' : status === 'fail' || status === 'review_fail' || status === 'timeout' || status === 'error' ? 'bad' : 'off';
  return {
    card: run.id,
    kind: review ? '验收' : '实施',
    of: parent && parent !== run.id ? parent : undefined,
    status,
    tone,
    title: run.title,
    project: run.project,
    updatedAt: Math.floor(run.finished ?? 0),
  };
}

describe('sidebar groups projected result.json runs', () => {
  it('keeps a fail result in 要你处理 when the cc ruling is not applied', () => {
    const grouped = groupSidebarWorthSeeing(runs.map(recordedCard).map(session), [], now);
    expect(titles(grouped, 'attention')).toEqual(expect.arrayContaining([...passed, failed]));
    expect(titles(grouped, 'delivered')).not.toEqual(expect.arrayContaining(passed));
  });

  it('drops rounds whose cc-ruling first line says 判通过 and keeps a real fail', () => {
    const projected = projectWfRunsForSidebar(runs, rulings);
    expect(projected.map((card) => card.card)).toEqual(
      expect.arrayContaining(['lody-1205-healcode-rv2', 'lody-1205-slownet-rv2', 'lody-1205-webver-rv3', 'lody-1205-idlecpu-rv2'])
    );
    expect(projected.find((card) => card.card === 'lody-1205-healcode')?.verdictCard).toBe('lody-1205-healcode-rv2');
    expect(projected.find((card) => card.card === 'lody-1205-webver')?.verdictCard).toBe('lody-1205-webver-rv3');
    expect(projected.find((card) => card.card === 'lody-1205-healcode-rv2')?.status).toBe('pass');
    expect(projected.find((card) => card.card === 'lody-1205-idlecpu-rv2')?.status).toBe('fail');

    const grouped = groupSidebarWorthSeeing(projected.map(session), [], now);
    expect(titles(grouped, 'delivered')).toEqual(expect.arrayContaining(passed));
    expect(titles(grouped, 'attention')).not.toEqual(expect.arrayContaining(passed));
    expect(titles(grouped, 'attention')).toContain(failed);
    expect(titles(grouped, 'delivered')).not.toContain(failed);

    const synced = projectSidebarWfInput({
      sessions: runs.map(recordedCard).map(session),
      board: [],
      rulings,
    });
    const fromSynced = groupSidebarWorthSeeing(synced.sessions, synced.board, now);
    expect(titles(fromSynced, 'attention')).toEqual([failed]);
    expect(titles(fromSynced, 'delivered')).toEqual(expect.arrayContaining(passed));

    const secondLine = projectWfRunsForSidebar(
      [
        { id: 'lody-1205-line', status: 'pass', accept: 'pass', finished: 1796496993, title: '第二行不算通过', project: 'Lody' },
        { id: 'lody-1205-line-rv2', status: 'fail', accept: 'review', finished: 1796496993, project: 'Lody' },
      ],
      { 'lody-1205-line-rv2': '结论行没有通过。\ncc 裁决：判通过' }
    );
    expect(secondLine.find((card) => card.card === 'lody-1205-line-rv2')?.status).toBe('fail');
    const secondGrouped = groupSidebarWorthSeeing(secondLine.map(session), [], now);
    expect(titles(secondGrouped, 'attention')).toContain('第二行不算通过');
  });
});
