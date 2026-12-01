export const queueText = {
  cancelEdit: 'sessions.messageQueue.cancelEdit',
  sendNowSteer: 'sessions.messageQueue.sendNowSteer',
  steerUnsupportedQueued: 'sessions.messageQueue.steerUnsupportedQueued',
  steerConfigMismatchQueued: 'sessions.messageQueue.steerConfigMismatchQueued',
  steerUnconfirmed: 'sessions.messageQueue.steerUnconfirmed',
} as const;

type QueueTextKey = (typeof queueText)[keyof typeof queueText];

export const queueTranslations = {
  en: {
    [queueText.cancelEdit]: 'Cancel edit (Esc)',
    [queueText.sendNowSteer]: 'Send now (Steer)',
    [queueText.steerUnsupportedQueued]: 'This session does not support steering. Message queued.',
    [queueText.steerConfigMismatchQueued]:
      'The running reply uses different settings. Message queued.',
    [queueText.steerUnconfirmed]:
      'Steer delivery is unconfirmed. Check the conversation before resending.',
  },
  zh_CN: {
    [queueText.cancelEdit]: '取消编辑（Esc）',
    [queueText.sendNowSteer]: '立即发送（引导）',
    [queueText.steerUnsupportedQueued]: '该会话不支持引导，已排队',
    [queueText.steerConfigMismatchQueued]: '当前回复使用的设置不同，消息已排队',
    [queueText.steerUnconfirmed]: '引导送达状态未确认，请查看会话后再决定是否重发',
  },
} satisfies Record<'en' | 'zh_CN', Record<QueueTextKey, string>>;
