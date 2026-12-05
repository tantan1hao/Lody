import type { SessionId, WfCardMeta } from '@lody/shared';
import { describe, expect, it } from 'vitest';
import { groupSidebarWorthSeeing } from '../src/components/sidebar-worth-seeing';

const now = Date.UTC(2026, 11, 5, 12);
const recent = now / 1000 - 60;

function session(id: string, title: string, wf?: WfCardMeta, ageMs = 60_000) {
  return {
    id: id as SessionId,
    title,
    wf,
    createdAt: new Date(now - ageMs).toISOString(),
    lastMessageAt: now - ageMs,
  };
}

describe('wf sidebar groups', () => {
  it('groups the implementation with the latest review and keeps old sessions accessible', () => {
    const result = groupSidebarWorthSeeing(
      [
        session('running', '▶在跑｜优化调度服务 · agentcpm-1205-ssdopt', {
          card: 'agentcpm-1205-ssdopt',
          status: 'running',
          rounds: 2,
        }),
        session('run-review', '▶验收｜复核调度服务 · agentcpm-1205-ssdopt-rv2'),
        session('delivery', '✓通过｜恢复手机交接 · lody-1205-mobile-transfer', {
          card: 'lody-1205-mobile-transfer',
          from: 'lody-1205-transfer-old',
          status: 'pass',
        }),
        session('review1', '!没验全｜复核手机交接 · lody-1205-mobile-transfer-rv'),
        session('review2', '✓通过｜二轮验收 · lody-1205-mobile-transfer-rv2'),
        session('superseded', '✓通过｜旧交接 · lody-1205-transfer-old'),
        session('internal', '✓自测通过｜验证调度员 · wf-1205-allin-w2'),
        session('old', '✓通过｜昨日交付 · lody-1204-old', undefined, 86_400_000),
        session('decision', '!等你｜确认上线时段 · lody-1205-release'),
        {
          ...session('directory', '▶在跑｜验证执行器 · lody-1205-scheduler'),
          directory: '/tmp/w1work',
        },
      ],
      [],
      now
    );

    expect(result.attention.map((row) => row.sessionId)).toEqual(['decision']);
    expect(result.running).toMatchObject([
      { sessionId: 'running', round: 2, reviewStatus: 'running', ownerSessionId: 'running' },
    ]);
    expect(result.delivered).toMatchObject([
      {
        sessionId: 'delivery',
        round: 2,
        reviewStatus: 'passed',
        reportSessionId: 'review2',
        ownerSessionId: 'delivery',
      },
    ]);
    expect(result.other).toEqual([
      'run-review',
      'review1',
      'review2',
      'superseded',
      'internal',
      'old',
      'directory',
    ]);
  });

  it('opens the active review when implementation has ended, with implementation as the fallback', () => {
    const implementation = session('implementation', '✓通过｜实施 · lody-1205-reviewing');
    const review = {
      card: 'lody-1205-reviewing-rv',
      status: 'running',
      updatedAt: recent,
    };

    expect(
      groupSidebarWorthSeeing(
        [implementation, session('review', '进行中', review)],
        [review],
        now
      ).running
    ).toMatchObject([{ sessionId: 'implementation', ownerSessionId: 'review' }]);
    expect(groupSidebarWorthSeeing([implementation], [review], now).running).toMatchObject([
      { sessionId: 'implementation', ownerSessionId: 'implementation' },
    ]);
  });

  it('uses the synced status and completion time ahead of the title and last message', () => {
    const item = session('work', '✓通过｜手机入口 · lody-1205-entry');
    expect(
      groupSidebarWorthSeeing(
        [item],
        [
          {
            card: 'lody-1205-entry',
            status: 'running',
            rounds: 3,
            updatedAt: recent,
          },
        ],
        now
      ).running
    ).toMatchObject([{ sessionId: 'work', round: 3 }]);

    expect(
      groupSidebarWorthSeeing(
        [item],
        [
          {
            card: 'lody-1205-entry',
            status: 'pass',
            updatedAt: recent - 86_400,
          },
        ],
        now
      ).other
    ).toEqual(['work']);
  });
});
