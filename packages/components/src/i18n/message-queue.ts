export const queueText = {
  cancelEdit: 'sessions.messageQueue.cancelEdit',
  sendNowSteer: 'sessions.messageQueue.sendNowSteer',
  steerUnsupportedQueued: 'sessions.messageQueue.steerUnsupportedQueued',
  steerConfigMismatchQueued: 'sessions.messageQueue.steerConfigMismatchQueued',
  guideTargetChanged: 'sessions.messageQueue.guideTargetChanged',
  ownerSteerCapabilityPending: 'sessions.messageQueue.ownerSteerCapabilityPending',
  steerDelivering: 'sessions.messageQueue.steerDelivering',
  steerTimedOut: 'sessions.messageQueue.steerTimedOut',
  steerQueueInstead: 'sessions.messageQueue.steerQueueInstead',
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
    [queueText.guideTargetChanged]:
      'The active turn changed. Check the conversation and try again.',
    [queueText.ownerSteerCapabilityPending]:
      'Waiting for the host machine to confirm steering support. Try again once it is available.',
    [queueText.steerDelivering]: 'Steering · Will deliver after the current step',
    [queueText.steerTimedOut]: 'Steer not delivered',
    [queueText.steerQueueInstead]: 'Queue instead',
    [queueText.steerUnconfirmed]:
      'Steer delivery is unconfirmed. Check the conversation before resending.',
  },
  zh_CN: {
    [queueText.cancelEdit]: '取消编辑（Esc）',
    [queueText.sendNowSteer]: '立即发送（引导）',
    [queueText.steerUnsupportedQueued]: '该会话不支持引导，已排队',
    [queueText.steerConfigMismatchQueued]: '当前回复使用的设置不同，消息已排队',
    [queueText.guideTargetChanged]: '当前回复已变化，请查看会话后重试',
    [queueText.ownerSteerCapabilityPending]: '托管机器尚未确认引导能力，请稍后重试',
    [queueText.steerDelivering]: '引导中·将在当前步骤结束后送达',
    [queueText.steerTimedOut]: '引导未送达',
    [queueText.steerQueueInstead]: '改为排队',
    [queueText.steerUnconfirmed]: '引导送达状态未确认，请查看会话后再决定是否重发',
  },
} satisfies Record<'en' | 'zh_CN', Record<QueueTextKey, string>>;
