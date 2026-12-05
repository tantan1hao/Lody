// @vitest-environment jsdom
import { it } from 'vitest';
import { runArchiveServerConfirmation } from './fixtures/archive-server-confirm';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it(
  'writes and confirms the archive from the menu, and rolls back a rejected confirmation',
  () => runArchiveServerConfirmation(6),
  15_000
);
