import { describe, expect, it } from 'vitest';
import type { SessionInputBlock, WfCardMeta } from '@lody/shared';

import {
  buildWfChatSend,
  wfChatRoute,
  wfClosedReviewTarget,
  wfNoticeText,
  wfSendToastLabel,
} from '../src/components/sessions/wf-notice-text';

const review = (status: string, extra: Partial<WfCardMeta> = {}): WfCardMeta => ({
  card: 'lody-1201-06d-rv2',
  kind: '验收',
  of: 'lody-1201-06d',
  status,
  ...extra,
});
const impl = (status: string): WfCardMeta => ({ card: 'lody-1201-06d', kind: '实施', status });
const text = (t: string): SessionInputBlock => ({ type: 'text', text: t });
const image = { type: 'image', url: 'x.png' } as unknown as SessionInputBlock;

describe('direct chat on a wf card: where the words go', () => {
  it('steers a running card into the worker without stopping it', () => {
    for (const wf of [impl('running'), review('running')]) {
      expect(wfChatRoute(wf)).toEqual({ mode: 'steer', card: wf.card, label: '插话给工人' });
      expect(wfNoticeText(wf)).toContain('直接插给正在干活的工人');
      expect(wfNoticeText(wf)).not.toContain('停稳');
      expect(wfSendToastLabel(wf)).toBe('插话给工人');
    }
  });

  it('hands a finished impl card its own words to resume', () => {
    for (const status of ['pass', 'review_fail', 'fail', 'timeout', 'stopped']) {
      expect(wfChatRoute(impl(status))).toEqual({
        mode: 'resume',
        card: 'lody-1201-06d',
        implCard: 'lody-1201-06d',
        label: '交给实施卡续跑',
      });
      expect(wfNoticeText(impl(status))).toContain('交给它续跑');
    }
  });

  it('routes a review card with a verdict to the impl card it reviewed', () => {
    for (const status of ['review_fail', 'pass', 'fail']) {
      expect(wfClosedReviewTarget(review(status))).toBe('lody-1201-06d');
      expect(wfChatRoute(review(status))).toMatchObject({ mode: 'resume', implCard: 'lody-1201-06d' });
      expect(wfNoticeText(review(status))).toContain('交给实施卡 lody-1201-06d 续跑');
      expect(wfSendToastLabel(review(status))).toBe('交给实施卡 lody-1201-06d 续跑');
    }
  });

  it('keeps a review card without a verdict or target on its own card', () => {
    expect(wfClosedReviewTarget(review('timeout'))).toBeNull();
    expect(wfChatRoute(review('timeout'))).toMatchObject({ mode: 'resume', implCard: null });
    expect(wfSendToastLabel(review('timeout'))).toBe('交给这张验收卡续跑');
    expect(wfClosedReviewTarget(review('review_fail', { of: '' }))).toBeNull();
    expect(wfClosedReviewTarget(impl('review_fail'))).toBeNull();
  });

  it('still tells the writer and split sessions where the words land', () => {
    expect(wfNoticeText({ card: 'c', status: 'pass', role: '写手' })).toContain('写手会话');
    expect(wfNoticeText({ card: 'c', status: 'pass', role: '分块 2' })).toContain('合回主卡');
  });
});

describe('buildWfChatSend', () => {
  it('sends a steer command for a running card', () => {
    expect(buildWfChatSend(impl('running'), [text(' 先别动测试 ')])).toEqual({
      ok: true,
      label: '插话给工人',
      command: { action: 'steer', card: 'lody-1201-06d', text: '先别动测试', from: 'chat' },
      warning: null,
    });
  });

  it('sends a resume command for a finished card, keeping the card the words were said in', () => {
    const sent = buildWfChatSend(review('review_fail'), [text('按验收意见改')]);
    expect(sent).toMatchObject({
      ok: true,
      label: '交给实施卡 lody-1201-06d 续跑',
      command: { action: 'resume', card: 'lody-1201-06d-rv2', text: '按验收意见改', from: 'chat' },
    });
  });

  it('only warns about images and files, and still sends the words', () => {
    const sent = buildWfChatSend(impl('running'), [text('看图'), image]);
    expect(sent.ok).toBe(true);
    if (sent.ok) {
      expect(sent.command.text).toBe('看图');
      expect(sent.warning).toContain('图片和文件没转过去');
    }
  });

  it('refuses a message with no words', () => {
    expect(buildWfChatSend(impl('running'), [image])).toMatchObject({ ok: false });
    expect(buildWfChatSend(impl('pass'), [text('   ')])).toMatchObject({ ok: false });
  });
});
