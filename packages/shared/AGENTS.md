# packages/shared

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.

- Group rooms are `SessionMeta.sessionKind === 'room'` with `memberRoleIds`.
  They are not a Workspace Flock catalog family.
- Visible room speech is `MessageContent` kind `room_speech`. Agent-to-agent
  visible posts use `agent_message`. Do not add a fourth history `Role`.
- Caps live in `group-chat.ts` and must not change: 3 rounds, 10 member
  messages, 2 per member turn, 6 members.
- `sessionGroupChat` protocol version is advertised and checked from
  `machine-protocol-capabilities.ts` only.

- The `sessionPromptDelivery` machine capability splits an executor's dispatch RPC
  acceptance from ACP prompt receipt. The user history row's `promptDelivery` is
  independent of the turn outcome. Only a definite pre-handoff failure carries a
  `promptDeliveryRetryToken`. Retry consumes that token under per-session dispatch
  serialization and keeps the original user-turn id. A prompt write interrupted
  without an ACP receipt has an unknown outcome and must not be replayed blindly.
- A composer send blocked before dispatch sets `dispatchDeferred` without either
  legacy lifecycle field (`status` or `read`). Old readers leave it unconfirmed and
  old executors skip it in ordinary history scans. Explicit resend offers the same
  turn via RPC and sets the same marker for other retryable failures. Resends
  require the agent receipt on receipt-capable daemons, or durable processing
  or a terminal status on legacy daemons. Unmarked legacy terminal history
  remains delivered when the ACP receipt field is absent.
