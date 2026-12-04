import { describe, expect, it } from 'vitest';
import type { WfCardMeta } from '@lody/shared';

import {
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

describe('where the words said in a wf session go', () => {
  it('names the impl card when the review card already has a verdict', () => {
    for (const status of ['review_fail', 'pass', 'fail']) {
      expect(wfClosedReviewTarget(review(status))).toBe('lody-1201-06d');
      expect(wfNoticeText(review(status))).toContain('交给实施卡 lody-1201-06d');
      expect(wfNoticeText(review(status))).not.toContain('这是 wf 的卡');
      expect(wfSendToastLabel(review(status))).toBe('交给实施卡 lody-1201-06d 接着改');
    }
  });

  it('keeps a review card without a verdict on its own session', () => {
    expect(wfClosedReviewTarget(review('running'))).toBeNull();
    expect(wfNoticeText(review('running'))).toContain('wf 先停稳');
    expect(wfSendToastLabel(review('running'))).toBe('停下按你的话改');
    expect(wfClosedReviewTarget(review('timeout'))).toBeNull();
    expect(wfNoticeText(review('timeout'))).toContain('这是 wf 的卡');
  });

  it('does not reroute an impl card or a review card with no target', () => {
    const impl: WfCardMeta = { card: 'lody-1201-06d', kind: '实施', status: 'review_fail' };
    expect(wfClosedReviewTarget(impl)).toBeNull();
    expect(wfSendToastLabel(impl)).toBe('交给 wf 接着做');
    expect(wfClosedReviewTarget(review('review_fail', { of: '' }))).toBeNull();
  });

  it('still tells the writer and split sessions where the words land', () => {
    expect(wfNoticeText({ card: 'c', status: 'pass', role: '写手' })).toContain('写手会话');
    expect(wfNoticeText({ card: 'c', status: 'pass', role: '分块 2' })).toContain('合回主卡');
  });
});
