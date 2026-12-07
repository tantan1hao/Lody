import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import type { SessionId, WorkspaceId } from '@lody/shared';

export type PromptWriteState = 'writing' | 'written' | 'not-written' | 'received';

/**
 * Keep the most recent ACP write for each serialized session across daemon
 * restarts. Record intent before touching the pipe: an interrupted write
 * cannot safely be replayed because ACP has no prompt idempotency key.
 */
export class SessionPromptJournal {
  constructor(private readonly workspaceId: WorkspaceId) {}

  private file(sessionId: SessionId): string {
    const key = createHash('sha256')
      .update(JSON.stringify([this.workspaceId, sessionId]))
      .digest('hex');
    return join(getLodyDataDir(), 'prompt-journal', key);
  }

  read(sessionId: SessionId, turnId: string): PromptWriteState | undefined {
    let raw: string;
    try {
      raw = readFileSync(this.file(sessionId), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    const [recordedId, state] = JSON.parse(raw) as [string, PromptWriteState];
    return recordedId === turnId ? state : undefined;
  }

  write(sessionId: SessionId, turnId: string, state: PromptWriteState): void {
    const file = this.file(sessionId);
    mkdirSync(join(getLodyDataDir(), 'prompt-journal'), { recursive: true, mode: 0o700 });
    writeFileSync(file + '.tmp', JSON.stringify([turnId, state]), { mode: 0o600 });
    renameSync(file + '.tmp', file);
  }
}
