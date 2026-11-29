/**
 * Cloud-backed product capabilities.
 *
 * UI and CLI features render/enable themselves by asking `capabilities.has(...)`,
 * never by asking "is Convex configured" or "which build is this". The local
 * (open-source) platform exposes an empty set; the cloud platform exposes all of
 * them (some may later become plan-dependent).
 */
export const PLATFORM_CAPABILITIES = [
  /** Multi-device sync over Loro Streams. */
  'cloudSync',
  /** Account UI: login, logout, profile, device pairing. */
  'cloudAccount',
  /** Workspace switcher / creation / management UI. */
  'multiWorkspace',
  /** Billing, subscription and checkout surfaces. */
  'billing',
  /** Cloud-aggregated token and cost reporting. */
  'usageAnalytics',
  /** Sharing sessions/machines/projects with workspace members. */
  'teamSharing',
  /** GitHub App integration (repo registry, brokered tokens, PR status). */
  'githubIntegration',
  /** Dispatching work to machines other than the local one. */
  'remoteMachines',
  /** Official machine pairing, credentials and hosted machine directory. */
  'managedMachineEnrollment',
  /** Push notifications / live activity. */
  'notifications',
  /** In-app bug report upload. */
  'bugReport',
  /** Shareable remote preview tunnels (local loopback preview is always available). */
  'remotePreview',
  /** Product analytics / crash reporting. */
  'telemetry',
  /** Official hosted `/session-images` upload and download. */
  'officialAttachments',
  /** Agent Role library and Agent Role group-chat rooms (sidebar New group, Settings → Agent Roles). */
  'agentRoles',
  /** Links to the hosted product: docs, community, feedback, download page, website. */
  'helpLinks',
  /** "Add GitHub repository" entry points that lead to the GitHub integration settings. */
  'githubRepos',
  /** In-app update banner backed by the official release feed. */
  'updateBanner',
  /** Settings → Experimental features (Review agent). */
  'experimentalFeatures',
] as const;

export type PlatformCapability = (typeof PLATFORM_CAPABILITIES)[number];

export interface PlatformCapabilities {
  has(capability: PlatformCapability): boolean;
  list(): readonly PlatformCapability[];
}

export function createCapabilitySet(
  capabilities: Iterable<PlatformCapability>
): PlatformCapabilities {
  const set = new Set(capabilities);
  const frozen = Object.freeze([...set]);
  return {
    has: (capability) => set.has(capability),
    list: () => frozen,
  };
}

/** The open-source local platform: no cloud-backed capability is available. */
export const LOCAL_PLATFORM_CAPABILITIES: PlatformCapabilities = createCapabilitySet([]);

/** Self-hosted single-user UI: remote dispatch is backed directly by machine Flocks. */
export const SELF_HOSTED_PLATFORM_CAPABILITIES: PlatformCapabilities = createCapabilitySet([
  'remoteMachines',
  // Same-origin Web Push plus the operator ntfy topic. Not OneSignal / product cloud.
  'notifications',
]);

/** The cloud platform baseline: every capability (entitlement gating happens elsewhere). */
export const CLOUD_PLATFORM_CAPABILITIES: PlatformCapabilities =
  createCapabilitySet(PLATFORM_CAPABILITIES);
