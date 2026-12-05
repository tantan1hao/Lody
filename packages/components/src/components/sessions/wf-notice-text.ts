import type { SessionInputBlock, WfCardMeta } from '@lody/shared';
import type { WfCommand } from '@/components/jiangong/wf-command';

const REVIEW_VERDICTS = new Set(['pass', 'review_fail', 'fail']);

/**
 * 已经出了结论的验收卡 wf 不让续跑：长官在这种会话里说的话，由 macpro 的同步程序交给它验的那张实施卡。
 * 返回那张实施卡的卡号；不是这种情况返回 null。
 */
export function wfClosedReviewTarget(wf: WfCardMeta): string | null {
  if (wf.kind !== '验收' || !wf.of) return null;
  return REVIEW_VERDICTS.has(wf.status ?? '') ? wf.of : null;
}

/**
 * wf 卡会话里直接聊天，话去哪：一套规则，聊天框说明、发送键、提示条和发出去的命令都从这里取。
 * - 卡在跑：插话给正在干活的工人（macpro 上 `wf steer`），不先停；wf 不支持插话时同步程序才退回「停稳再续跑」。
 * - 卡已结束：带着原话交给实施卡续跑；已出结论的验收卡交给它验的那张实施卡。
 */
export type WfChatRoute =
  | { mode: 'steer'; card: string; label: string }
  | { mode: 'resume'; card: string; implCard: string | null; label: string };

export function wfChatRoute(wf: WfCardMeta): WfChatRoute {
  if (wf.status === 'running') return { mode: 'steer', card: wf.card, label: '插话给工人' };
  const implCard = wfClosedReviewTarget(wf);
  if (implCard) return { mode: 'resume', card: wf.card, implCard, label: `交给实施卡 ${implCard} 续跑` };
  if (wf.kind === '验收') return { mode: 'resume', card: wf.card, implCard: null, label: '交给这张验收卡续跑' };
  return { mode: 'resume', card: wf.card, implCard: wf.card, label: '交给实施卡续跑' };
}

/** wf 会话聊天框上方的说明：长官在这里说的话去哪了。 */
export function wfNoticeText(wf: WfCardMeta): string {
  const route = wfChatRoute(wf);
  const how =
    route.mode === 'steer'
      ? '这张卡正在跑。你在这里说的话直接插给正在干活的工人，它不停下，接着按你的话改（半分钟内送到）。'
      : route.implCard && route.implCard !== wf.card
        ? `这张验收卡已经出了结论，不能再接着跑。你在这里说的话会带着原话交给实施卡 ${route.implCard} 续跑，改完照常验收、回传项目经理。`
        : '这张卡已经结束。你在这里说的话带着原话交给它续跑，做完照常验收、回传项目经理。';
  const where =
    wf.role === '写手'
      ? '这里是写手会话，干活的是执行会话；你的话照样交给这张卡。'
      : wf.role?.startsWith('分块')
        ? '分块已经合回主卡，你的话交给主卡接着做。'
        : '';
  return [how, where, wf.noImport ?? ''].filter(Boolean).join(' ');
}

/** 发送键和提示条上的那句话。 */
export function wfSendToastLabel(wf: WfCardMeta): string {
  return wfChatRoute(wf).label;
}

export type WfChatSend =
  | { ok: false; error: string }
  | { ok: true; label: string; command: WfCommand; warning: string | null };

/**
 * 把聊天框里要发的内容变成给 wf 的一条命令。只收文字：图片和文件只提示没转过去，不挡文字。
 * 命令带 from: 'chat'，macpro 的同步程序按卡的实时状态再判一次（在跑先 steer，结束了续跑实施卡）。
 */
export function buildWfChatSend(wf: WfCardMeta, blocks: readonly SessionInputBlock[]): WfChatSend {
  const text = blocks
    .flatMap((b) => (b.type === 'text' ? [b.text] : []))
    .join('\n')
    .trim();
  if (!text) return { ok: false, error: '这是 wf 的卡，只能把文字交给工人；图片和文件请发给项目经理' };
  const route = wfChatRoute(wf);
  return {
    ok: true,
    label: route.label,
    command: { action: route.mode, card: wf.card, text, from: 'chat' },
    warning: blocks.some((b) => b.type !== 'text') ? '图片和文件没转过去：只把文字交给了工人' : null,
  };
}
