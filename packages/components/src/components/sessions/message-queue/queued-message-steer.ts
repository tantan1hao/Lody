import {
  getAcpCapabilityCacheEntryAuthority,
  getAcpCapabilityCacheKey,
  getMachineFlockAcpCapabilities,
  type AcpCapabilityAuthority,
  type AcpCapabilityCacheEntry,
  type AgentConfigId,
  type MachineId,
} from '@lody/shared';
import type { WorkspaceRuntime } from '@/atoms/runtime';
import { resyncMachineFlockRows } from '@/hooks/use-machine-flock-rows';

export const STEER_DELIVERY_TIMEOUT_MS = 120_000;

export function isSteerDeliveryExpired(timestamp: string): boolean {
  const sentAt = Date.parse(timestamp);
  return !Number.isFinite(sentAt) || Date.now() - sentAt >= STEER_DELIVERY_TIMEOUT_MS;
}

export function shouldRequestNativeQueueSteer(
  authority: AcpCapabilityAuthority,
  capability: Pick<AcpCapabilityCacheEntry, 'acknowledgedSteer'> | undefined
): boolean {
  return authority === 'authoritative' && capability?.acknowledgedSteer === true;
}

export async function refreshQueueSteerCapability(
  runtime: Pick<WorkspaceRuntime, 'repo' | 'workspaceId'>,
  machineId: MachineId,
  configId: AgentConfigId
): Promise<boolean | undefined> {
  const rows = await resyncMachineFlockRows(runtime, machineId, {
    readOptions: { families: ['acpCapability'] },
  });
  const capability =
    rows && getMachineFlockAcpCapabilities(rows)[getAcpCapabilityCacheKey(configId)];
  return getAcpCapabilityCacheEntryAuthority(capability, undefined) === 'authoritative'
    ? capability?.acknowledgedSteer
    : undefined;
}
