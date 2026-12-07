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

- Session history is a Loro list. Its key extractor does not collapse
  concurrent insertions. When an RPC recovery row and the original user row
  have the same id, transcript readers use `readSessionHistory` so the recovered
  reply and terminal status survive a late producer sync at the first copy's
  position. RPC-gated replies use the same read helper to remain adjacent
  when a subsequent user turn merges between the question and its reply.
