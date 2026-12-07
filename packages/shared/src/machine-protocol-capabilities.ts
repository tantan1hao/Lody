/**
 * Durable protocols understood by a Machine daemon.
 *
 * Values are positive integer protocol versions so clients can negotiate a
 * compatible workflow without coupling behavior to a CLI release version.
 * Unknown keys must be preserved by readers for forward compatibility.
 */
export type MachineProtocolCapabilities = Record<string, number>;

export const MACHINE_PROTOCOL_CAPABILITIES = {
  localProjectRemoval: 'localProjectRemoval',
  providerSetup: 'providerSetup',
  sessionAgentSwitch: 'sessionAgentSwitch',
  sessionImageSend: 'sessionImageSend',
  sessionImageGet: 'sessionImageGet',
  sessionFileGet: 'sessionFileGet',
  sessionGroupChat: 'sessionGroupChat',
  backgroundTaskControl: 'backgroundTaskControl',
  sessionPromptDelivery: 'sessionPromptDelivery',
} as const;

export const LOCAL_PROJECT_REMOVAL_PROTOCOL_VERSION = 1;
export const PROVIDER_SETUP_PROTOCOL_VERSION = 1;
export const SESSION_AGENT_SWITCH_PROTOCOL_VERSION = 1;
export const SESSION_IMAGE_SEND_PROTOCOL_VERSION = 1;
export const SESSION_IMAGE_GET_PROTOCOL_VERSION = 1;
export const SESSION_FILE_GET_PROTOCOL_VERSION = 1;
export const SESSION_GROUP_CHAT_PROTOCOL_VERSION = 1;
export const BACKGROUND_TASK_CONTROL_PROTOCOL_VERSION = 1;
export const BACKGROUND_TASK_OUTPUT_PROTOCOL_VERSION = 2;
const SESSION_PROMPT_DELIVERY_PROTOCOL_VERSION = 1;

type MachineProtocolCapabilityCarrier = {
  protocolCapabilities?: MachineProtocolCapabilities;
};

export function getMachineProtocolCapabilityVersion(
  machine: MachineProtocolCapabilityCarrier | null | undefined,
  capability: string
): number {
  const version = machine?.protocolCapabilities?.[capability];
  return typeof version === 'number' && Number.isInteger(version) && version > 0 ? version : 0;
}

export function machineSupportsProtocolCapability(
  machine: MachineProtocolCapabilityCarrier | null | undefined,
  capability: string,
  minimumVersion = 1
): boolean {
  return getMachineProtocolCapabilityVersion(machine, capability) >= minimumVersion;
}

/**
 * The capability set this build advertises, and the checks that read it.
 *
 * Advertiser and checker share these bindings on purpose: a key and its
 * required version must never travel apart, because a mismatch fails silently
 * in the "supported" direction and there is no version fallback to catch it.
 */
export const CURRENT_MACHINE_PROTOCOL_CAPABILITIES: MachineProtocolCapabilities = {
  [MACHINE_PROTOCOL_CAPABILITIES.localProjectRemoval]: LOCAL_PROJECT_REMOVAL_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.providerSetup]: PROVIDER_SETUP_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.sessionAgentSwitch]: SESSION_AGENT_SWITCH_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.sessionImageSend]: SESSION_IMAGE_SEND_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.sessionImageGet]: SESSION_IMAGE_GET_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.sessionFileGet]: SESSION_FILE_GET_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.sessionGroupChat]: SESSION_GROUP_CHAT_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.backgroundTaskControl]: BACKGROUND_TASK_OUTPUT_PROTOCOL_VERSION,
  [MACHINE_PROTOCOL_CAPABILITIES.sessionPromptDelivery]: SESSION_PROMPT_DELIVERY_PROTOCOL_VERSION,
};

/** Whether the target daemon supports preflighted local-project worktree cleanup and results. */
export function machineSupportsLocalProjectRemovalProtocol(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.localProjectRemoval,
    LOCAL_PROJECT_REMOVAL_PROTOCOL_VERSION
  );
}

/** Whether the target daemon can consume a durable `providerSetup` Flock row. */
export function machineSupportsProviderSetupProtocol(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.providerSetup,
    PROVIDER_SETUP_PROTOCOL_VERSION
  );
}

/** Whether the target daemon can soft-switch the agent on an existing Session. */
export function machineSupportsSessionAgentSwitchProtocol(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.sessionAgentSwitch,
    SESSION_AGENT_SWITCH_PROTOCOL_VERSION
  );
}

/** Whether the target daemon can store a composer image for ACP vision. */
export function machineSupportsSessionImageSendProtocol(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.sessionImageSend,
    SESSION_IMAGE_SEND_PROTOCOL_VERSION
  );
}

/** Whether this running process advertises `sessionImageSend` on its own binding. */
export function currentProcessSupportsSessionImageSendProtocol(): boolean {
  return machineSupportsProtocolCapability(
    { protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES },
    MACHINE_PROTOCOL_CAPABILITIES.sessionImageSend,
    SESSION_IMAGE_SEND_PROTOCOL_VERSION
  );
}

/**
 * Flock machine meta can lag a just-upgraded local daemon. The session
 * machine is still this process, so the current advertised set is the
 * negotiation source — not the CLI release version.
 */
export function sessionMachineSupportsImageSend(args: {
  machine: MachineProtocolCapabilityCarrier | null | undefined;
  isLocalMachine: boolean;
}): boolean {
  return (
    machineSupportsSessionImageSendProtocol(args.machine) ||
    (args.isLocalMachine && currentProcessSupportsSessionImageSendProtocol())
  );
}

/** Whether the target daemon can return a stored session image for display. */
export function machineSupportsSessionImageGetProtocol(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.sessionImageGet,
    SESSION_IMAGE_GET_PROTOCOL_VERSION
  );
}

/** Whether the target daemon can return a stored session file for download. */
export function machineSupportsSessionFileGetProtocol(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.sessionFileGet,
    SESSION_FILE_GET_PROTOCOL_VERSION
  );
}

/** Whether the target daemon can orchestrate room group turns. */
export function machineSupportsSessionGroupChatProtocol(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.sessionGroupChat,
    SESSION_GROUP_CHAT_PROTOCOL_VERSION
  );
}

export function machineSupportsSessionPromptDelivery(
  machine: MachineProtocolCapabilityCarrier | null | undefined
): boolean {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.sessionPromptDelivery,
    SESSION_PROMPT_DELIVERY_PROTOCOL_VERSION
  );
}
