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

- Session history is a Loro list. Its key extractor cannot collapse concurrent
  inserts. The executing CLI reconciles backfilled user rows against late
  originals in the raw list before writing lifecycle state. Keep
  `readSessionHistory` for a reader that has received the insertion and is
  still waiting for the repair to sync.
