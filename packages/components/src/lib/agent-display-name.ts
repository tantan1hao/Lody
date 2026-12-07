import {
  REGISTRY_ACP_AGENTS,
  getBuiltinAgentByAgentType,
  type AgentConfigCliType,
} from '@lody/shared';

const registryNameMap = new Map(REGISTRY_ACP_AGENTS.map((a) => [a.id, a.name] as const));

export function getAgentDisplayName(
  cliType: AgentConfigCliType | null | undefined,
  agentType: string | null | undefined
): string | null {
  if (!cliType || !agentType) return null;
  if (cliType === 'builtin') {
    return getBuiltinAgentByAgentType(agentType)?.displayName ?? agentType;
  }
  // Custom agentTypes are per-config uuid slugs; the config's `name` is the
  // real display name, which callers with access to the config should prefer.
  if (cliType === 'custom') return 'Custom Agent';
  return registryNameMap.get(agentType) ?? agentType;
}
