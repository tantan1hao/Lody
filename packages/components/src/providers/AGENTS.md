# Workspace provider guidelines

`CLAUDE.md` is a symlink to this file. Parent `AGENTS.md` files also apply.

## Mirrors over synced docs tolerate unknown root keys

Every `new Mirror(...)` over a doc that syncs between clients must pass
`ignoreUnknownProperties: true`. Peers on a newer schema write root keys this
build does not declare; without the flag loro-mirror rejects the entire state
with `Unknown property: <key>`, so the older client can never write to that doc
again. Contract test: `packages/shared/tests/session-doc-forward-compat.test.ts`.

## Streams connection cardinality

- Capability discovery and refresh must reuse the workspace runtime's existing Machine
  Flock and Machine RPC transports.
- Never create or retain a Streams/Flock subscription per agent config or refresh request.
  Live connection cardinality must stay bounded by workspace/machine topology and must not
  grow with the number of agent configs. More configs may add serialized RPC requests, not
  live Streams connections.
- Release any one-shot document handle or subscription that is not already owned by the
  workspace runtime.
- Browser home and sidebar render from metadata. Start session body sync on an
  explicit open (including a direct session URL) or send. The background session
  eager-sync coordinator runs on Electron and the native mobile shell only.
  Load document mirrors on store acquisition and the self-hosted Web Machine
  RPC client on the first request.

## Self-hosted composition

- `SelfHostedPlatformProvider` supplies one static user/workspace from validated config;
  it does not emulate official login, invitations, account mutation, pairing, or Convex.
- Self-hosted Electron uses dual sync so its own machine remains on the local data plane;
  Web OSS uses Streams-only sync. Machine visibility comes from the existing Machine Flock
  owner fallback, and official machine enrollment stays gated separately.

- Web OSS meta snapshot maintenance replays into a fresh, pull-only Flock.
  Upload at that replay's acknowledged Streams cursor and recheck the current
  snapshot position before PUT. A live workspace replica may contain edits that
  have never reached the stream. Keep maintenance outside workspace readiness
  and cancel it when the durable transport detaches. Read the snapshot and its
  suffix separately so slow responses hold no SQLite iterator open. Resume
  only from a fully applied response. Use transfer inactivity deadlines, and
  start new maintenance rounds only from visible pages.

## Workspace switching

- The `$workspaceName` route owns the render-time target slug. Workspace-scoped UI must
  require that target, the active runtime, and the runtime-owned doc-meta snapshot to agree
  before reading singleton caches. Shared visibility and sharing hooks enforce this gate by
  default when mounted under `WorkspaceRouteTargetProvider`; scope mismatch returns an empty
  projection and disables queries, Machine Flock, sharing, and eager-sync inputs. Provider-
  external consumers such as `RuntimeProvider` retain their existing default behavior. Explicit
  `workspaceId` / `enabled` options remain fenced by the route scope and cannot reopen stale work.

## Web OSS metadata download

- Finite metadata reads renew their two-minute idle budget for each 4 KiB
  received. The first join has a separate 45-second budget outside active
  reads. Background reconciliation waits for the first metadata join.
- Reconnect preserves durable metadata cursors. An explicit replay protocol
  error or three consecutive joins without download progress abandons the
  suspect cursor after closing the failed transport.
- An interrupted multipart bootstrap can reuse a complete snapshot at its
  advertised snapshot offset. Its remaining increments always go through
  normal Streams catch-up and the repo persistence barrier before a cursor
  advances. A timed-out transport cannot complete that barrier after recovery
  has started a new attempt.
