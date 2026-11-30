import { afterEach, describe, expect, it } from 'vitest';

import {
  WF_CARD_DRAG_TYPE,
  appendSessionWfCardDraft,
  appendWfCardChip,
  appendWfCardToDraft,
  clearSessionWfCardDrafts,
  clearWfCardDrag,
  composePromptWithWfCards,
  formatWfCardPromptReference,
  getInFlightWfCardDrag,
  getSessionWfCardDrafts,
  hasWfCardTransfer,
  readWfCardDragPayload,
  removeSessionWfCardDraft,
  removeWfCardChip,
  subscribeWfCardDrag,
  writeWfCardDragData,
  type WfCardDragPayload,
} from '../src/lib/wf-card-drag';

function createMockDataTransfer(options: { throwOnSet?: boolean; throwOnGet?: boolean } = {}) {
  const store = new Map<string, string>();
  const dt = {
    effectAllowed: 'none',
    get types() {
      return Array.from(store.keys());
    },
    setData(type: string, value: string) {
      if (options.throwOnSet) {
        throw new Error('restricted setData');
      }
      store.set(type.toLowerCase(), value);
    },
    getData(type: string) {
      if (options.throwOnGet) {
        throw new Error('restricted getData');
      }
      return store.get(type.toLowerCase()) ?? '';
    },
  };
  return dt as unknown as DataTransfer;
}

describe('wf-card-drag helpers', () => {
  afterEach(() => {
    clearWfCardDrag();
  });

  it('formats concise prompt reference with metadata, blocker, and non-duplicate goal', () => {
    const payload: WfCardDragPayload = {
      cardId: 'agentcpm-1126-01',
      project: 'agentCPM',
      status: '在跑',
      title: '   pilotdeck-rs   联调摸底   ',
      blocker: '等待上游 origin/master 合入后复测',
      goal: '只读摸底 pilotdeck-rs 当前 3 块模块差异与构建路径',
    };

    expect(formatWfCardPromptReference(payload)).toBe(
      [
        '关于任务卡 `agentcpm-1126-01`（agentCPM · 在跑 · pilotdeck-rs 联调摸底）：',
        '卡点：等待上游 origin/master 合入后复测',
        '目标：只读摸底 pilotdeck-rs 当前 3 块模块差异与构建路径',
      ].join('\n')
    );

    const sameTitleGoal: WfCardDragPayload = {
      cardId: 'pdrs-1126-02',
      title: '修复回传状态栏',
      goal: ' 修复回传状态栏 ',
    };
    expect(formatWfCardPromptReference(sameTitleGoal)).toBe(
      '关于任务卡 `pdrs-1126-02`（修复回传状态栏）：'
    );

    const longGoal = '超'.repeat(200);
    const truncated = formatWfCardPromptReference({
      cardId: 'duo-1126-03',
      goal: longGoal,
    });
    expect(truncated.split('\n')[1]).toHaveLength(`目标：`.length + 160);
    expect(truncated.endsWith('…')).toBe(true);
  });

  it('appends reference to draft and deduplicates existing card IDs case-insensitively', () => {
    const payload: WfCardDragPayload = {
      cardId: 'agentcpm-1126-01',
      project: 'agentCPM',
      status: '通过',
      title: '只读摸底已完成',
    };

    const first = appendWfCardToDraft('', payload);
    expect(first).toBe('关于任务卡 `agentcpm-1126-01`（agentCPM · 通过 · 只读摸底已完成）：');

    const withExistingText = appendWfCardToDraft('帮我看下这个进展   ', payload);
    expect(withExistingText).toBe(
      '帮我看下这个进展\n\n关于任务卡 `agentcpm-1126-01`（agentCPM · 通过 · 只读摸底已完成）：'
    );

    expect(appendWfCardToDraft(withExistingText, payload)).toBe(withExistingText);
    expect(
      appendWfCardToDraft('请分析 `AGENTCPM-1126-01` 为什么停了', payload)
    ).toBe('请分析 `AGENTCPM-1126-01` 为什么停了');
  });

  it('writes, inspects, reads, falls back to in-flight payload, and clears drag state', () => {
    let listenerCalls = 0;
    const unsubscribe = subscribeWfCardDrag(() => {
      listenerCalls += 1;
    });

    const dt = createMockDataTransfer();
    writeWfCardDragData(dt, {
      cardId: '  duo-1125-06-rv  ',
      project: '多Agent',
      status: '没过',
      title: '验收未通过',
    });

    expect(listenerCalls).toBe(1);
    expect(getInFlightWfCardDrag()).toMatchObject({
      cardId: 'duo-1125-06-rv',
      project: '多Agent',
      status: '没过',
      title: '验收未通过',
    });
    expect(hasWfCardTransfer(dt)).toBe(true);
    expect(dt.getData(WF_CARD_DRAG_TYPE)).toContain('duo-1125-06-rv');
    expect(dt.getData('text/plain')).toContain('`duo-1125-06-rv`');
    expect(readWfCardDragPayload(dt)).toMatchObject({
      cardId: 'duo-1125-06-rv',
      title: '验收未通过',
    });

    // Restricted DataTransfer still resolves from in-flight payload.
    const restrictedDt = createMockDataTransfer({ throwOnGet: true });
    expect(readWfCardDragPayload(restrictedDt)).toMatchObject({
      cardId: 'duo-1125-06-rv',
    });

    clearWfCardDrag();
    unsubscribe();
    expect(listenerCalls).toBe(2);
    expect(getInFlightWfCardDrag()).toBeNull();
    expect(readWfCardDragPayload(restrictedDt)).toBeNull();
  });

  it('manages deduplicated card chips, composes prompt with shifted spans, and tracks per-session drafts', () => {
    const cardA: WfCardDragPayload = {
      cardId: '  agentcpm-1126-01 ',
      project: 'agentCPM',
      status: '在跑',
      title: '摸底三个包',
    };
    const cardB: WfCardDragPayload = {
      cardId: 'xinli-1126-07',
      project: '心里',
      status: '在跑',
      title: '修复审计持久化',
    };

    const first = appendWfCardChip([], cardA);
    expect(first.added).toBe(true);
    expect(first.items).toHaveLength(1);
    expect(first.items[0]?.cardId).toBe('agentcpm-1126-01');

    // Duplicate check is case-insensitive
    const dup = appendWfCardChip(first.items, { cardId: 'AGENTCPM-1126-01' });
    expect(dup.added).toBe(false);
    expect(dup.items).toHaveLength(1);

    const second = appendWfCardChip(first.items, cardB);
    expect(second.added).toBe(true);
    expect(second.items).toHaveLength(2);

    const removed = removeWfCardChip(second.items, 'AGENTCPM-1126-01');
    expect(removed).toHaveLength(1);
    expect(removed[0]?.cardId).toBe('xinli-1126-07');

    // Card-only submit (no textarea text)
    const cardOnly = composePromptWithWfCards([first.items[0]!], '');
    expect(cardOnly.text).toBe(formatWfCardPromptReference(first.items[0]!));
    expect(cardOnly.spans).toBeUndefined();

    // Multi-card + user prompt with spans right-shifted accurately
    const userPrompt = '看下 @src/main.rs 这两张卡';
    const fileStart = userPrompt.indexOf('@src/main.rs');
    const fileEnd = fileStart + '@src/main.rs'.length;
    const composed = composePromptWithWfCards(
      second.items,
      userPrompt,
      [{ start: fileStart, end: fileEnd, kind: 'file' }]
    );
    const expectedPrefix = [
      formatWfCardPromptReference(first.items[0]!),
      formatWfCardPromptReference(cardB),
    ].join('\n\n');
    expect(composed.text).toBe(`${expectedPrefix}\n\n${userPrompt}`);
    expect(composed.spans).toHaveLength(1);
    const shifted = composed.spans![0]!;
    expect(composed.text.slice(shifted.start, shifted.end)).toBe('@src/main.rs');

    // Per-session cache lifecycle
    const sid = 'main-brain-session-test';
    clearSessionWfCardDrafts(sid);
    expect(getSessionWfCardDrafts(sid)).toEqual([]);
    expect(appendSessionWfCardDraft(sid, cardA)).toBe(true);
    expect(appendSessionWfCardDraft(sid, { cardId: 'AGENTCPM-1126-01' })).toBe(false);
    expect(appendSessionWfCardDraft(sid, cardB)).toBe(true);
    expect(getSessionWfCardDrafts(sid)).toHaveLength(2);
    expect(removeSessionWfCardDraft(sid, 'agentcpm-1126-01')).toHaveLength(1);
    clearSessionWfCardDrafts(sid);
    expect(getSessionWfCardDrafts(sid)).toEqual([]);
  });
});
