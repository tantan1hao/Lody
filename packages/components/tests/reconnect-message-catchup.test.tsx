// @vitest-environment jsdom
import { it } from 'vitest';
import { runReconnectMessageCatchup } from './fixtures/reconnect-message-catchup';

it(
  'replays two offline messages in order and once across three reconnects',
  () => runReconnectMessageCatchup(15),
  12_000
);
