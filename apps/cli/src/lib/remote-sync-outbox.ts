import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import type { Logger } from '@/utils/logger';

const STABLE_CONNECTION_MS = 1_000;
const RETRY_MS = 5_000;
const BATCH_SIZE = 4;

type PendingDocument = { doc_id: string; revision: string };

/** One workspace's durable retry index. LoroRepo continues to own the actual data. */
export class RemoteSyncOutbox {
  private db: Database.Database | undefined;
  private connected = false;
  private closed = false;
  private nextRunAt = 0;
  private afterDocId = '';
  private timer: ReturnType<typeof setTimeout> | undefined;
  private active: Promise<void> | undefined;
  private controller: AbortController | undefined;
  private readonly inProgressWrites = new Map<string, number>();
  private wakeRequested = false;

  constructor(
    private readonly dbPath: string,
    private readonly persist: () => Promise<void>,
    private readonly sync: (docId: string, signal: AbortSignal) => Promise<void>,
    private readonly logger: Logger
  ) {}

  async trackWrite(docId: string, write: () => Promise<boolean>): Promise<boolean> {
    if (this.closed) throw new Error('Remote sync outbox has closed');
    const revision = randomUUID();
    this.database()
      .prepare(
        'INSERT INTO pending_remote_sync (doc_id, revision) VALUES (?, ?) ' +
          'ON CONFLICT(doc_id) DO UPDATE SET revision = excluded.revision'
      )
      .run(docId, revision);
    const writers = this.inProgressWrites.get(docId) ?? 0;
    this.inProgressWrites.set(docId, writers + 1);
    try {
      const confirmed = await write();
      if (confirmed && !this.closed && this.inProgressWrites.get(docId) === 1) {
        this.remove(docId, revision);
      } else if (!this.closed) {
        await this.persist();
      }
      return confirmed;
    } finally {
      const remaining = (this.inProgressWrites.get(docId) ?? 1) - 1;
      if (remaining > 0) this.inProgressWrites.set(docId, remaining);
      else this.inProgressWrites.delete(docId);
      this.wakeRequested = true;
      this.schedule();
    }
  }

  setConnected(connected: boolean): void {
    if (this.closed || this.connected === connected) return;
    this.connected = connected;
    if (!connected) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.controller?.abort();
      return;
    }
    this.nextRunAt = Date.now() + STABLE_CONNECTION_MS;
    this.schedule();
  }

  async close(): Promise<void> {
    this.setConnected(false);
    this.closed = true;
    await this.active;
    this.db?.close();
  }

  private database(): Database.Database {
    if (!this.db) {
      const db = new Database(this.dbPath);
      try {
        db.exec(
          'CREATE TABLE IF NOT EXISTS pending_remote_sync (doc_id TEXT PRIMARY KEY, revision TEXT NOT NULL)'
        );
      } catch (error) {
        db.close();
        throw error;
      }
      this.db = db;
    }
    return this.db;
  }

  private schedule(): void {
    if (!this.connected || this.closed || this.timer || this.active) return;
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.wakeRequested = false;
        const controller = new AbortController();
        this.controller = controller;
        this.active = this.drainBatch(controller.signal)
          .catch((error: unknown) => {
            this.logger.warn(`Remote sync outbox drain failed: ${String(error)}`);
            this.nextRunAt = Math.max(this.nextRunAt, Date.now() + RETRY_MS);
            return true;
          })
          .then((hasPending) => {
            this.active = undefined;
            this.controller = undefined;
            if (hasPending || this.wakeRequested) this.schedule();
          });
      },
      Math.max(0, this.nextRunAt - Date.now())
    );
    this.timer.unref();
  }

  private async drainBatch(signal: AbortSignal): Promise<boolean> {
    const db = this.database();
    const list = db.prepare<[string, number], PendingDocument>(
      'SELECT doc_id, revision FROM pending_remote_sync WHERE doc_id > ? ORDER BY doc_id LIMIT ?'
    );
    let failed = false;
    for (const { doc_id: docId, revision } of list.all(this.afterDocId, BATCH_SIZE)) {
      if (signal.aborted) return true;
      this.afterDocId = docId;
      if (this.inProgressWrites.has(docId)) continue;
      try {
        await this.sync(docId, signal);
        if (signal.aborted) return true;
        if (this.remove(docId, revision)) {
          this.logger.debug(`Confirmed pending remote sync for ${docId}`);
        }
      } catch (error) {
        if (signal.aborted) return true;
        failed = true;
        this.logger.debug(`Pending remote sync for ${docId} will retry: ${String(error)}`);
      }
    }
    if (list.get(this.afterDocId, 1)) return true;

    // Revisit failures and new writes to earlier keys on the next pass.
    this.afterDocId = '';
    if (!list.get('', 1)) return false;
    if (failed) this.nextRunAt = Date.now() + RETRY_MS;
    else this.nextRunAt = Date.now() + STABLE_CONNECTION_MS;
    return true;
  }

  private remove(docId: string, revision: string): boolean {
    return (
      this.database()
        .prepare('DELETE FROM pending_remote_sync WHERE doc_id = ? AND revision = ?')
        .run(docId, revision).changes > 0
    );
  }
}
