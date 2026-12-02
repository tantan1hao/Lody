import type { LoroRepo } from 'loro-repo';
import { PersistCoalescer } from './persist-coalescer';

type RemoteSyncPersist = {
  reason: 'remote-doc-sync' | 'remote-meta-sync' | 'remote-flock-sync';
  flush: () => Promise<void>;
};

/** Batches cursor barriers while persisting only the replicas each cursor covers. */
export class RemoteSyncPersister {
  private readonly replicaPersists = new WeakMap<object, Map<string, RemoteSyncPersist>>();
  private readonly metaPersist: RemoteSyncPersist;
  private readonly coalescer: PersistCoalescer<RemoteSyncPersist>;
  private closed = false;

  constructor(
    private readonly repo: LoroRepo,
    options: { debounceMs: number; onError: (error: unknown, reasons: readonly string[]) => void }
  ) {
    this.metaPersist = { reason: 'remote-meta-sync', flush: () => repo.persistMetaNow() };
    this.coalescer = new PersistCoalescer({
      debounceMs: options.debounceMs,
      flush: async (persists) => {
        const failures = new Map<RemoteSyncPersist, unknown>();
        for (const persist of persists) {
          try {
            await persist.flush();
          } catch (error) {
            failures.set(persist, error);
          }
        }
        return failures;
      },
      onError: (error, persists) =>
        options.onError(
          error,
          persists.map(({ reason }) => reason)
        ),
    });
  }

  persistDoc(...[docId, doc]: Parameters<LoroRepo['persistDocNow']>): Promise<void> {
    return this.persistReplica(doc, docId, {
      reason: 'remote-doc-sync',
      flush: () => this.repo.persistDocNow(docId, doc),
    });
  }

  persistFlock(...[docId, flock]: Parameters<LoroRepo['persistFlockDocNow']>): Promise<void> {
    return this.persistReplica(flock, docId, {
      reason: 'remote-flock-sync',
      flush: () => this.repo.persistFlockDocNow(docId, flock),
    });
  }

  persistMeta(): Promise<void> {
    return this.persist(this.metaPersist);
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.coalescer.flushNow();
  }

  private persistReplica(replica: object, id: string, request: RemoteSyncPersist): Promise<void> {
    let persists = this.replicaPersists.get(replica);
    if (!persists) {
      persists = new Map();
      this.replicaPersists.set(replica, persists);
    }
    let persist = persists.get(id);
    if (!persist) {
      persist = request;
      persists.set(id, persist);
    }
    return this.persist(persist);
  }

  private persist(persist: RemoteSyncPersist): Promise<void> {
    if (this.closed) {
      return Promise.reject(
        new Error('Cannot persist a Streams cursor while the workspace is closing')
      );
    }
    return this.coalescer.requestAndWait(persist);
  }
}
