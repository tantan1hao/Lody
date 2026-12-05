import type { SessionId, WfCardMeta } from '@lody/shared';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { groupSidebarWorthSeeing } from '../src/components/sidebar-worth-seeing';

const now = Date.UTC(2026, 11, 6, 4, 30);
const recent = now / 1000 - 60;

function session(
  id: string,
  title: string,
  wf: WfCardMeta,
  updatedAt = recent
) {
  return {
    id: id as SessionId,
    title,
    wf: { ...wf, updatedAt: wf.updatedAt ?? updatedAt },
    createdAt: new Date((wf.updatedAt ?? updatedAt) * 1000).toISOString(),
    lastMessageAt: (wf.updatedAt ?? updatedAt) * 1000,
  };
}

function titles(result: ReturnType<typeof groupSidebarWorthSeeing>, key: 'attention' | 'delivered' | 'running') {
  return result[key].map((row) => row.title);
}

describe('sidebar keeps only the latest review', () => {
  it('puts a passed later review in 刚交付 when the implementation later passed', () => {
    const result = groupSidebarWorthSeeing(
      [
        session('transfer-old', '✗没过｜手机首次登录断线也能进 Lody 工作区', {
          card: 'lody-1205-mobile-transfer',
          kind: '实施',
          status: 'fail',
          tone: 'bad',
          title: '手机首次登录断线也能进 Lody 工作区',
          updatedAt: recent - 500,
        }),
        session('transfer', '✓通过｜手机首次登录断线也能进 Lody 工作区', {
          card: 'lody-1205-mobile-transfer',
          kind: '实施',
          status: 'pass',
          tone: 'ok',
          title: '手机首次登录断线也能进 Lody 工作区',
          updatedAt: recent - 100,
        }),
        session('transfer-rv', '✗没过｜验收', {
          card: 'lody-1205-mobile-transfer-rv',
          kind: '验收',
          of: 'lody-1205-mobile-transfer',
          status: 'fail',
          tone: 'bad',
          updatedAt: recent - 80,
        }),
        session('transfer-rv2', '✓通过｜二轮验收', {
          card: 'lody-1205-mobile-transfer-rv2',
          kind: '验收',
          of: 'lody-1205-mobile-transfer',
          status: 'pass',
          tone: 'ok',
          updatedAt: recent - 200,
        }),
      ],
      [],
      now
    );

    expect(titles(result, 'delivered')).toContain('手机首次登录断线也能进 Lody 工作区');
    expect(titles(result, 'attention')).not.toContain('手机首次登录断线也能进 Lody 工作区');
  });

  it('treats a cc ruling of 判通过 as the latest review result', () => {
    const directory = mkdtempSync(join(tmpdir(), 'lody-cc-ruling-'));
    try {
      writeFileSync(
        join(directory, 'cc-ruling.md'),
        'cc 裁决：判通过（3/3，结论行后粘了说明）。\n后面的说明不算第一行。\n'
      );
      const line = readFileSync(join(directory, 'cc-ruling.md'), 'utf8');
      const result = groupSidebarWorthSeeing(
        [
          session('heal', '✗验收没过｜自愈后保留原始错误码', {
            card: 'lody-1205-healcode',
            kind: '实施',
            status: 'pass',
            tone: 'bad',
            title: '自愈后保留原始错误码',
            verdictCard: 'lody-1205-healcode-rv2',
          }),
          session('heal-rv', '✗没过｜一轮', {
            card: 'lody-1205-healcode-rv',
            kind: '验收',
            of: 'lody-1205-healcode',
            status: 'fail',
            tone: 'bad',
            updatedAt: recent - 300,
          }),
          session('heal-rv2', '✗没过｜二轮', {
            card: 'lody-1205-healcode-rv2',
            kind: '验收',
            of: 'lody-1205-healcode',
            status: 'fail',
            tone: 'bad',
            updatedAt: recent - 10,
          }),
          session('slow', '✗验收没过｜弱网自动省流断网离线', {
            card: 'lody-1205-slownet',
            kind: '实施',
            status: 'pass',
            tone: 'bad',
            title: '弱网自动省流断网离线',
          }),
          session('slow-rv', '✗验收没过｜一轮', {
            card: 'lody-1205-slownet-rv',
            kind: '验收',
            of: 'lody-1205-slownet',
            status: 'review_fail',
            tone: 'bad',
            updatedAt: recent - 400,
          }),
          session('slow-rv2', '✗没过｜二轮', {
            card: 'lody-1205-slownet-rv2',
            kind: '验收',
            of: 'lody-1205-slownet',
            status: 'fail',
            tone: 'bad',
          }),
          session('ver', '✗验收没过｜网页版显示版本号提交短号构建时间', {
            card: 'lody-1205-webver',
            kind: '实施',
            status: 'pass',
            tone: 'bad',
            title: '网页版显示版本号提交短号构建时间',
          }),
          session('ver-rv3', '✗没过｜三轮', {
            card: 'lody-1205-webver-rv3',
            kind: '验收',
            of: 'lody-1205-webver',
            status: 'fail',
            tone: 'bad',
          }),
          session('idle', '✗验收没过｜停掉空闲时的定时器和动画', {
            card: 'lody-1205-idlecpu',
            kind: '实施',
            status: 'pass',
            tone: 'bad',
            title: '停掉空闲时的定时器和动画',
          }),
          session('idle-rv2', '✗没过｜二轮', {
            card: 'lody-1205-idlecpu-rv2',
            kind: '验收',
            of: 'lody-1205-idlecpu',
            status: 'fail',
            tone: 'bad',
          }),
        ],
        [],
        now,
        {
          'lody-1205-healcode-rv2': line,
          'lody-1205-slownet-rv': 'cc 裁决：判通过，但这是旧一轮。',
          'lody-1205-slownet-rv2': 'cc 裁决：判通过（4/4，结论行后粘了说明）。',
          'lody-1205-webver-rv3': 'cc 裁决：判通过（3/3，结论行后粘了说明）。',
          'lody-1205-idlecpu-rv2': null,
        }
      );

      expect(titles(result, 'delivered')).toEqual(
        expect.arrayContaining([
          '自愈后保留原始错误码',
          '弱网自动省流断网离线',
          '网页版显示版本号提交短号构建时间',
        ])
      );
      expect(titles(result, 'attention')).not.toEqual(
        expect.arrayContaining([
          '自愈后保留原始错误码',
          '弱网自动省流断网离线',
          '网页版显示版本号提交短号构建时间',
        ])
      );
      expect(titles(result, 'attention')).toContain('停掉空闲时的定时器和动画');
      expect(titles(result, 'delivered')).not.toContain('停掉空闲时的定时器和动画');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps a failed latest review in 要你处理 and drops a stopped card a later card took over', () => {
    const result = groupSidebarWorthSeeing(
      [
        session('idle', '✗验收没过｜停掉空闲时的定时器和动画', {
          card: 'lody-1205-idlecpu',
          kind: '实施',
          status: 'pass',
          tone: 'ok',
          title: '停掉空闲时的定时器和动画',
        }),
        session('idle-rv', '✗超时｜一轮', {
          card: 'lody-1205-idlecpu-rv',
          kind: '验收',
          of: 'lody-1205-idlecpu',
          status: 'timeout',
          tone: 'bad',
          updatedAt: recent - 500,
        }),
        session('idle-rv2', '✗没过｜二轮', {
          card: 'lody-1205-idlecpu-rv2',
          kind: '验收',
          of: 'lody-1205-idlecpu',
          status: 'fail',
          tone: 'bad',
          updatedAt: recent - 20,
        }),
        session('green', '✗出错｜最新集成版全量测试连跑两次', {
          card: 'lody-1206-green',
          kind: '实施',
          status: 'error',
          tone: 'bad',
          title: '最新集成版全量测试连跑两次',
          updatedAt: recent - 400,
        }),
        session('greenb', '▶在跑｜最新集成版全量测试连跑两次', {
          card: 'lody-1206-greenb',
          kind: '实施',
          status: 'running',
          tone: 'run',
          title: '最新集成版全量测试连跑两次',
        }),
        session('stopped', '■已停｜核对归档状态同步', {
          card: 'lody-1206-archsync-old',
          kind: '实施',
          status: 'stopped',
          tone: 'bad',
          title: '核对归档状态同步',
        }),
        session('stopped-next', '▶在跑｜核对归档状态同步', {
          card: 'lody-1206-archsync-oldb',
          kind: '实施',
          status: 'running',
          tone: 'run',
          title: '核对归档状态同步',
        }),
      ],
      [],
      now
    );

    expect(titles(result, 'attention')).toContain('停掉空闲时的定时器和动画');
    expect(titles(result, 'delivered')).not.toContain('停掉空闲时的定时器和动画');
    expect(titles(result, 'attention')).not.toContain('最新集成版全量测试连跑两次');
    expect(titles(result, 'running').filter((title) => title === '最新集成版全量测试连跑两次')).toEqual([
      '最新集成版全量测试连跑两次',
    ]);
    expect(titles(result, 'attention')).not.toContain('核对归档状态同步');
  });

  it('uses the later end time when two reviews share a round number', () => {
    const earlierPass = groupSidebarWorthSeeing(
      [
        session('tidy', '✓通过｜后台任务面板只留在跑和刚结束的', {
          card: 'lody-1205-bgtidy',
          kind: '实施',
          status: 'pass',
          tone: 'ok',
          title: '后台任务面板只留在跑和刚结束的',
        }),
        session('tidy-rv', '✓通过｜同轮较早', {
          card: 'lody-1205-bgtidy-rv',
          kind: '验收',
          of: 'lody-1205-bgtidy',
          status: 'pass',
          tone: 'ok',
          updatedAt: recent - 500,
        }),
        session('tidy-rv1', '✗没过｜同轮较晚', {
          card: 'lody-1205-bgtidy-rv1',
          kind: '验收',
          of: 'lody-1205-bgtidy',
          status: 'fail',
          tone: 'bad',
          updatedAt: recent - 10,
        }),
      ],
      [],
      now
    );

    expect(titles(earlierPass, 'attention')).toContain('后台任务面板只留在跑和刚结束的');
    expect(titles(earlierPass, 'delivered')).not.toContain('后台任务面板只留在跑和刚结束的');
  });
});
