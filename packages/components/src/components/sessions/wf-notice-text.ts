import type { WfCardMeta } from '@lody/shared';

const REVIEW_VERDICTS = new Set(['pass', 'review_fail', 'fail']);

/**
 * 已经出了结论的验收卡 wf 不让续跑：长官在这种会话里说的话，由 macpro 的同步程序交给它验的那张实施卡。
 * 返回那张实施卡的卡号；不是这种情况返回 null。
 */
export function wfClosedReviewTarget(wf: WfCardMeta): string | null {
  if (wf.kind !== '验收' || !wf.of) return null;
  return REVIEW_VERDICTS.has(wf.status ?? '') ? wf.of : null;
}

/** wf 会话聊天框上方的说明：长官在这里说的话去哪了。 */
export function wfNoticeText(wf: WfCardMeta): string {
  const implCard = wfClosedReviewTarget(wf);
  const how = implCard
    ? `这张验收卡已经出了结论，不能再接着跑。你在这里说的话会带着原话交给实施卡 ${implCard} 接着改，改完照常验收、回传项目经理。`
    : wf.status === 'running'
      ? '这张卡 wf 正在跑。你在这里说的话不直接发给模型：wf 先停稳，再带着你的原话接着做（半分钟内生效）。'
      : '这是 wf 的卡。你在这里说的话交给 wf：带着你的原话接着做，做完照常验收、回传项目经理。';
  const where =
    wf.role === '写手'
      ? '这里是写手会话，干活的是执行会话；你的话照样交给这张卡。'
      : wf.role?.startsWith('分块')
        ? '分块已经合回主卡，你的话交给主卡接着做。'
        : '';
  return [how, where, wf.noImport ?? ''].filter(Boolean).join(' ');
}

/** 发出去时提示条上的那句话。 */
export function wfSendToastLabel(wf: WfCardMeta): string {
  const implCard = wfClosedReviewTarget(wf);
  if (implCard) return `交给实施卡 ${implCard} 接着改`;
  return wf.status === 'running' ? '停下按你的话改' : '交给 wf 接着做';
}
