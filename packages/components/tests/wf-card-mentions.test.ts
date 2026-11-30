import { describe, expect, it } from 'vitest';
import type { MachineId, SessionId, SessionMeta, WfCardMeta } from '@lody/shared';

import {
  extractWfCardIdsFromText,
  resolveMentionedWfCards,
} from '../src/lib/wf-card-mentions';

function makeWfSession(
  id: string,
  wf: Partial<WfCardMeta>,
  overrides: Partial<SessionMeta> = {}
): SessionMeta {
  return {
    id: id as SessionId,
    machineId: 'machine-local' as MachineId,
    createdAt: '2026-11-26T07:00:00.000Z',
    userId: 'user-1',
    cliType: 'builtin',
    agentType: 'claude',
    wf: {
      card: 'agentcpm-1126-01',
      status: 'run',
      label: '在跑',
      tone: 'run',
      ...wf,
    },
    ...overrides,
  };
}

describe('wf-card-mentions helpers', () => {
  it('extracts valid card IDs in order, deduplicates case-insensitively, and ignores dates or noise', () => {
    const text = [
      '今天是 2026-11-26，当前派了只读摸底卡 `agentcpm-1126-01` 和并行分块卡 pdrs-1126-02-b。',
      '前两天已经跑了 `duo-1125-06-rv`，重复提到的 `AGENTCPM-1126-01` 不应重复，',
      '普通日期 1999-12-31、单数字前缀 a-1126-01 以及过长词 verylongprefixnamehere-1126-01 应忽略。',
    ].join('\n');

    expect(extractWfCardIdsFromText(text)).toEqual([
      'agentcpm-1126-01',
      'pdrs-1126-02-b',
      'duo-1125-06-rv',
    ]);
  });

  it('respects the extraction limit', () => {
    const text =
      'aa-1126-01 bb-1126-02 cc-1126-03 dd-1126-04 ee-1126-05 ff-1126-06 gg-1126-07';
    expect(extractWfCardIdsFromText(text)).toEqual([
      'aa-1126-01',
      'bb-1126-02',
      'cc-1126-03',
      'dd-1126-04',
      'ee-1126-05',
      'ff-1126-06',
    ]);
    expect(extractWfCardIdsFromText(text, 2)).toEqual(['aa-1126-01', 'bb-1126-02']);
  });

  it('prefers non-archived execution sessions over writer/archived sessions and sorts relatedSessions by role', () => {
    const writerSession = makeWfSession(
      'sess-writer',
      { card: 'agentcpm-1126-01', role: '写手', label: '已写完', tone: 'ok', updatedAt: 100 },
      { isArchived: true }
    );
    const reviewSession = makeWfSession('sess-review', {
      card: 'agentcpm-1126-01',
      role: '验收',
      label: '验收中',
      tone: 'run',
      updatedAt: 250,
    });
    const execSession = makeWfSession('sess-exec', {
      card: 'agentcpm-1126-01',
      role: '执行',
      label: '在跑',
      tone: 'run',
      title: 'pilotdeck-rs 联调摸底',
      updatedAt: 200,
    });

    const resolved = resolveMentionedWfCards({
      cardIds: ['agentcpm-1126-01', 'unknown-1126-99'],
      sessions: [writerSession, reviewSession, execSession],
      boardCards: [],
    });

    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({
      cardId: 'agentcpm-1126-01',
      primarySessionId: 'sess-exec',
      noSession: false,
      tone: 'run',
    });
    expect(resolved[0]?.relatedSessions.map((item) => item.sessionId)).toEqual([
      'sess-exec',
      'sess-review',
      'sess-writer',
    ]);
  });

  it('falls back to machine board cards with noSession=true and filters unknown IDs', () => {
    const boardCard: WfCardMeta = {
      card: 'pdrs-1126-03',
      status: 'wait',
      label: '等你',
      tone: 'wait',
      title: '确认是否需要拉取最新 upstream',
      project: 'PDRS',
    };

    const resolved = resolveMentionedWfCards({
      cardIds: ['not-a-real-card-1126-01', 'pdrs-1126-03'],
      sessions: [],
      boardCards: [boardCard],
    });

    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({
      cardId: 'pdrs-1126-03',
      primarySessionId: null,
      noSession: true,
      tone: 'wait',
      relatedSessions: [],
    });
  });
});
