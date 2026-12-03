import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Provider, createStore } from 'jotai';
import type { MachineId, SessionId, SessionMeta, WfCardMeta } from '@lody/shared';

import { machineMetaCacheAtom, sessionMetaCacheAtom } from '../src/atoms/doc-meta';
import { AssistantWfCardMentions } from '../src/components/ai-gui/wf-card-mentions';
import { parseAssistantMarkdown } from '../src/lib/assistant-markdown';
import { describeWfCardStatusNote, extractWfCardIdsFromText } from '../src/lib/wf-card-mentions';

function makeSession(id: string, wf: WfCardMeta): SessionMeta {
  return {
    id: id as SessionId,
    machineId: 'machine-local' as MachineId,
    createdAt: '2026-12-03T12:00:00.000Z',
    userId: 'user-1',
    cliType: 'builtin',
    agentType: 'claude',
    wf,
  };
}

function renderMentions(
  text: string,
  sessions: SessionMeta[] = [],
  boardCards: WfCardMeta[] = []
): string {
  const store = createStore();
  store.set(
    sessionMetaCacheAtom,
    Object.fromEntries(sessions.map((session) => [session.id, session]))
  );
  store.set(machineMetaCacheAtom, {
    'machine-local': { wfBoard: { cards: boardCards } },
  } as never);
  return renderToStaticMarkup(
    <Provider store={store}>
      <AssistantWfCardMentions text={text} />
    </Provider>
  );
}

describe('plain wf card mentions', () => {
  it('reads bare card ids, drops duplicates, and skips code blocks, urls, and paths', () => {
    const text = [
      'lody-1203-ux01 已派出，还有 wf-1203-p12g 与 agentcpm-1204-r07-rv3。',
      '重复 LODY-1203-UX01。',
      '反引号 `wf-1203-p12g` 仍算同一张。只写反引号的 `lody-1203-bt01` 也要。',
      '路径 /Users/mac/wf/runs/lody-1203-ux09/card.md 不算。',
      '网址 https://example.com/runs/wf-1203-p99g 不算。',
      '```',
      'agentcpm-1204-r07-rv9',
      '```',
    ].join('\n');

    expect(extractWfCardIdsFromText(text)).toEqual([
      'lody-1203-ux01',
      'wf-1203-p12g',
      'agentcpm-1204-r07-rv3',
      'lody-1203-bt01',
    ]);
  });

  it('keeps the six-card cap', () => {
    const text = 'aa-1203-01 bb-1203-02 cc-1203-03 dd-1203-04 ee-1203-05 ff-1203-06 gg-1203-07';
    expect(extractWfCardIdsFromText(text)).toHaveLength(6);
    expect(extractWfCardIdsFromText(text)).not.toContain('gg-1203-07');
  });

  it('does not render a card or a hint for an unknown bare id', () => {
    const html = renderMentions('lody-1203-zz99 已派出，`lody-1203-zz98` 也写了');
    expect(html).not.toContain('data-wf-card-mention');
    expect(html).not.toContain('可能还在排队');
    expect(html).not.toContain('lody-1203-zz99');
  });

  it('does not render a card when a known id appears only inside a path or code block', () => {
    const board: WfCardMeta[] = [
      { card: 'lody-1203-ux01', label: '排队', status: '排队', tone: 'wait', title: '派出' },
    ];
    const html = renderMentions(
      ['看 /Users/mac/wf/runs/lody-1203-ux01/card.md', '```', 'lody-1203-ux01', '```'].join('\n'),
      [],
      board
    );
    expect(html).not.toContain('data-wf-card-mention');
  });

  it('renders a live card for a known bare id and the four status notes', () => {
    const nowMs = Date.now();
    const queued: WfCardMeta = {
      card: 'lody-1203-q01',
      label: '排队',
      status: '排队',
      tone: 'wait',
      title: '等空位的卡',
      after: ['lody-1203-a01', 'lody-1203-a02'],
    };
    const running: WfCardMeta = {
      card: 'lody-1203-r01',
      label: '在跑',
      status: 'running',
      tone: 'run',
      title: '正在做的卡',
      startedAt: Math.floor(nowMs / 1000) - 12 * 60 - 30,
    };
    const review: WfCardMeta = {
      card: 'lody-1203-v01',
      label: '等验收',
      status: '等验收',
      tone: 'wait',
      title: '等验收的卡',
    };
    const failed: WfCardMeta = {
      card: 'lody-1203-f01',
      label: '没过',
      status: '没过',
      tone: 'bad',
      title: '没过的卡',
    };

    expect(describeWfCardStatusNote(queued, nowMs)).toBe('等空位');
    expect(describeWfCardStatusNote({ ...queued, after: undefined }, nowMs)).toBe('等空位');
    expect(describeWfCardStatusNote(running, nowMs)).toBe('已跑 12 分钟');
    expect(describeWfCardStatusNote(review, nowMs)).toBe('做完了，在独立验收');
    expect(describeWfCardStatusNote(failed, nowMs)).toBe('验收没过，等返修');

    const html = renderMentions(
      'lody-1203-q01 已派出，lody-1203-r01 在做，lody-1203-v01 等验收，lody-1203-f01 没过',
      [makeSession('sess-run', running)],
      [queued, review, failed]
    );

    expect(html).toContain('data-wf-card-mention="lody-1203-q01"');
    expect(html).toContain('data-wf-card-mention="lody-1203-r01"');
    expect(html).toContain('data-wf-card-mention="lody-1203-v01"');
    expect(html).toContain('data-wf-card-mention="lody-1203-f01"');
    expect(html).toContain('等空位');
    expect(html).not.toContain('前面还有');
    expect(html).toContain('已跑 12 分钟');
    expect(html).toContain('做完了，在独立验收');
    expect(html).toContain('验收没过，等返修');
    expect(html.match(/data-wf-card-mention=/g)).toHaveLength(4);
  });

  it('does not count passed predecessor cards as people ahead in the queue', () => {
    expect(
      describeWfCardStatusNote({
        status: 'queued',
        label: '排队',
        after: ['lody-1203-a01', 'lody-1203-a02'],
      })
    ).toBe('等空位');
  });

  it('explains a card whose supervisor label is 自测通过·验收中', () => {
    const card: WfCardMeta = {
      card: 'lody-1203-ux04',
      status: 'pass',
      label: '自测通过·验收中',
      tone: 'ok',
      verdictCard: 'lody-1203-ux04-rv',
      title: '裸卡号实时卡片',
    };
    expect(describeWfCardStatusNote(card)).toBe('做完了，在独立验收');
    const html = renderMentions('lody-1203-ux04 已派出', [], [card]);
    expect(html).toContain('data-wf-card-mention="lody-1203-ux04"');
    expect(html).toContain('做完了，在独立验收');
  });

  it('skips quoted code fences, relative paths, and www urls', () => {
    expect(
      extractWfCardIdsFromText('> ```\n> lody-1203-ux01\n> ```\n\nlody-1203-ux02 已派出')
    ).toEqual(['lody-1203-ux02']);
    expect(extractWfCardIdsFromText('> lody-1203-ux03 已派出')).toEqual(['lody-1203-ux03']);
    expect(extractWfCardIdsFromText('./logs/build-lody-1203-ux01.md')).toEqual([]);
    expect(extractWfCardIdsFromText('www.example.com/?card=lody-1203-ux01')).toEqual([]);
    expect(extractWfCardIdsFromText('lody-1203-ux01 已派出')).toEqual(['lody-1203-ux01']);
  });

  it('skips an indented code block', () => {
    expect(extractWfCardIdsFromText('请查看日志：\n\n    lody-1203-ux01')).toEqual([]);
  });

  it('reads a card id after a fence closed by a longer backtick run', () => {
    expect(extractWfCardIdsFromText('```text\n用法示例\n````\n\nlody-1203-ux01 已派出')).toEqual([
      'lody-1203-ux01',
    ]);
  });

  it('skips a card id that is only a markdown link address', () => {
    expect(extractWfCardIdsFromText('[打开日志](lody-1203-ux01.md)')).toEqual([]);
  });

  it('does not read a bare filename, a file url, and still reads the id after a chinese comma', () => {
    expect(extractWfCardIdsFromText('请打开 lody-1203-ux01.md')).toEqual([]);
    expect(extractWfCardIdsFromText('打开 file:///tmp/lody-1203-ux01')).toEqual([]);
    expect(extractWfCardIdsFromText('https://example.com，lody-1203-ux01 已派出')).toEqual([
      'lody-1203-ux01',
    ]);
  });

  it('reads the card id after a www autolink that swallowed a chinese comma', () => {
    expect(extractWfCardIdsFromText('www.example.com，lody-1203-ux01 已派出')).toEqual([
      'lody-1203-ux01',
    ]);
    expect(extractWfCardIdsFromText('www.example.com/lody-1203-ux01')).toEqual([]);
  });

  it('skips a file url including the fragment after the hash', () => {
    expect(extractWfCardIdsFromText('file:///tmp/report.md#lody-1203-ux01')).toEqual([]);
    expect(extractWfCardIdsFromText('file:///tmp/lody-1203-ux01')).toEqual([]);
  });

  it('skips a whole path token, including a chinese filename', () => {
    expect(extractWfCardIdsFromText('请打开 /tmp/中文-lody-1203-ux01')).toEqual([]);
    expect(extractWfCardIdsFromText('请打开 /tmp/lody-1203-ux01/card.md')).toEqual([]);
  });

  it('does not read a card id from an image alt or an image address', () => {
    expect(extractWfCardIdsFromText('![lody-1203-ux01](report.png)')).toEqual([]);
    expect(extractWfCardIdsFromText('![看图](lody-1203-ux01.png)')).toEqual([]);
  });

  it('keeps an explicit link destination that contains non-ascii text', () => {
    const tree = parseAssistantMarkdown('[https://example.com/报告](https://example.com/报告)');
    const paragraph = tree.children?.[0];
    const link = paragraph?.children?.[0];
    expect(link?.url).toBe('https://example.com/报告');
  });

  it('keeps a backtick card id when the same line later mentions a path', () => {
    expect(extractWfCardIdsFromText('见 `lody-1203-ux01`，详见/tmp/card.md')).toEqual([
      'lody-1203-ux01',
    ]);
  });

  it('says 等空位 for a capacity wait projected as waiting with no unfinished predecessor', () => {
    const card: WfCardMeta = {
      card: 'lody-1203-ux01',
      status: 'waiting',
      label: '等前置',
      tone: 'off',
      after: [],
      title: '等空位',
    };
    expect(describeWfCardStatusNote(card)).toBe('等空位');
    const html = renderMentions('lody-1203-ux01 已派出', [], [card]);
    expect(html).toContain('data-wf-card-status-note');
    expect(html).toContain('等空位');
    expect(html).not.toContain('等前置卡');
    expect(html).not.toContain('前面还有');
  });

  it('says 等前置卡 only when a known predecessor is still unfinished', () => {
    const waiting: WfCardMeta = {
      card: 'lody-1203-ux01',
      status: 'waiting',
      label: '等前置',
      tone: 'off',
      after: ['lody-1203-prev'],
      title: '等前置',
    };
    const running: WfCardMeta = {
      card: 'lody-1203-prev',
      status: 'running',
      label: '在跑',
      tone: 'run',
      title: '前置',
    };
    const passed: WfCardMeta = { ...running, status: 'pass', label: '通过' };
    expect(describeWfCardStatusNote(waiting, Date.now(), [waiting, running])).toBe('等前置卡');
    expect(describeWfCardStatusNote(waiting, Date.now(), [waiting, passed])).toBe('等空位');
    expect(describeWfCardStatusNote({ ...waiting, after: ['lody-1203-missing'] })).toBe('等空位');
    const html = renderMentions('lody-1203-ux01 已派出', [], [waiting, running]);
    expect(html).toContain('等前置卡');
    expect(html).not.toContain('前面还有');
  });
});
