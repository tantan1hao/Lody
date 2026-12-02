import { createHash } from 'node:crypto';
import { constants, copyFileSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isSessionDocRoomId } from '@lody/shared';
import Database from 'better-sqlite3';
import {
  isContainer,
  LoroDoc,
  LoroList,
  LoroMap,
  LoroMovableList,
  LoroText,
  LoroTree,
  type ContainerID,
} from 'loro-crdt';

type Candidate = {
  roomId: string;
  beforeBytes: number;
  afterBytes: number;
};

type CompactResult = {
  candidates: Candidate[];
  beforeBytes: number;
  afterBytes: number;
};

type SizedDoc = {
  roomId: string;
  beforeBytes: number;
  updatedAt: number;
};

const diskBytes = (dbPath: string): number =>
  statSync(dbPath).size + (statSync(`${dbPath}-wal`, { throwIfNoEntry: false })?.size ?? 0);

function currentState(doc: LoroDoc) {
  const roots = doc.getShallowValue();
  const pending = Object.values(roots).map((id) => doc.getContainerById(id));
  const containers = new Map<ContainerID, unknown>();
  for (const container of pending) {
    if (!container || containers.has(container.id)) continue;
    containers.set(container.id, container instanceof LoroText ? container.toDelta() : null);
    if (container instanceof LoroMap) {
      for (const [, value] of container.entries()) {
        if (isContainer(value)) pending.push(value);
      }
    } else if (container instanceof LoroList || container instanceof LoroMovableList) {
      for (const value of container.toArray()) {
        if (isContainer(value)) pending.push(value);
      }
    } else if (container instanceof LoroTree) {
      for (const node of container.nodes()) {
        if (!node.isDeleted()) pending.push(node.data);
      }
    }
  }
  return { roots, containers, value: doc.toJSON() };
}

function shallowSnapshot(blobs: Uint8Array[]): Uint8Array {
  const doc = new LoroDoc();
  try {
    if (doc.importBatch(blobs).pending?.size) {
      throw new Error('Unresolved Loro updates');
    }
    const frontiers = doc.frontiers();
    if (frontiers.length === 0) throw new Error('Missing Loro frontiers');
    const snapshot = doc.export({ mode: 'shallow-snapshot', frontiers });
    const reopened = LoroDoc.fromSnapshot(snapshot);
    try {
      if (
        reopened.oplogVersion().compare(doc.oplogVersion()) !== 0 ||
        !isDeepStrictEqual(currentState(reopened), currentState(doc))
      ) {
        throw new Error('Shallow snapshot did not preserve the Loro document state');
      }
      return snapshot;
    } finally {
      reopened.free();
    }
  } finally {
    doc.free();
  }
}

export function compactLoroRepo(
  dbPath: string,
  { thresholdBytes, dryRun }: { thresholdBytes: number; dryRun: boolean }
): CompactResult {
  if (!Number.isSafeInteger(thresholdBytes) || thresholdBytes <= 0) {
    throw new RangeError('The compaction threshold must be a positive integer byte count');
  }
  return dryRun
    ? previewRepo(dbPath, thresholdBytes)
    : compactDatabase(dbPath, thresholdBytes, false);
}

function previewRepo(dbPath: string, thresholdBytes: number): CompactResult {
  const suffixes = ['', '-wal', '-journal'];
  const fileStamps = () =>
    suffixes.map((suffix) => {
      const stat = statSync(dbPath + suffix, { bigint: true, throwIfNoEntry: false });
      return stat && [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs];
    });
  const directory = mkdtempSync(join(tmpdir(), 'lody-db-preview-'));
  const copyPath = join(directory, 'repo.sqlite3');
  try {
    // Even a read-only SQLite connection can initialize a WAL shared-memory file.
    const before = fileStamps();
    if (!before[0]) throw new Error('SQLite repository file does not exist');
    for (const [index, suffix] of suffixes.entries()) {
      if (before[index])
        copyFileSync(dbPath + suffix, copyPath + suffix, constants.COPYFILE_FICLONE);
    }
    if (!isDeepStrictEqual(fileStamps(), before)) {
      throw new Error('SQLite repository changed during preview. Retry when writes have stopped.');
    }
    return compactDatabase(copyPath, thresholdBytes, true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function compactDatabase(dbPath: string, thresholdBytes: number, dryRun: boolean): CompactResult {
  const databaseBytesBefore = diskBytes(dbPath);
  const db = new Database(dbPath, { fileMustExist: true, readonly: dryRun, timeout: 0 });
  try {
    // EXCLUSIVE stays in effect across the commit, checkpoints and VACUUM.
    if (!dryRun) db.pragma('locking_mode = EXCLUSIVE');
    const compact = db.transaction(() => {
      if (!dryRun) {
        const integrity = db.pragma('integrity_check') as { integrity_check: string }[];
        if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') {
          throw new Error('SQLite integrity check failed');
        }
        if (db.prepare('SELECT 1 FROM remote_cursors LIMIT 1').get()) {
          throw new Error('This repository has remote cursors. Use --dry-run to estimate savings.');
        }
      }

      const rows = db
        .prepare<[number], SizedDoc>(
          `
        SELECT doc_id AS roomId, SUM(bytes) AS beforeBytes, MAX(updated_at) AS updatedAt
        FROM (
          SELECT doc_id, length(snapshot) AS bytes, updated_at FROM docs
          UNION ALL
          SELECT doc_id, length(update_data) AS bytes, created_at AS updated_at FROM doc_updates
        )
        WHERE doc_id GLOB 'session-*'
        GROUP BY doc_id HAVING SUM(bytes) > ?
        ORDER BY doc_id
      `
        )
        .all(thresholdBytes);
      const readSnapshot = db
        .prepare<[string], Buffer>('SELECT snapshot FROM docs WHERE doc_id = ?')
        .pluck();
      const readUpdates = db
        .prepare<
          [string],
          Buffer
        >('SELECT update_data FROM doc_updates WHERE doc_id = ? ORDER BY id')
        .pluck();
      const hasDigest =
        !dryRun &&
        (db.pragma('table_info(docs)') as { name: string }[]).some(
          (column) => column.name === 'snapshot_digest'
        );
      const replace = dryRun
        ? undefined
        : db.prepare(`
        INSERT INTO docs (doc_id, snapshot, updated_at${hasDigest ? ', snapshot_digest' : ''})
        VALUES (?, ?, ?${hasDigest ? ', ?' : ''})
        ON CONFLICT(doc_id) DO UPDATE SET snapshot = excluded.snapshot,
          updated_at = excluded.updated_at${hasDigest ? ', snapshot_digest = excluded.snapshot_digest' : ''}
      `);
      const deleteUpdates = dryRun
        ? undefined
        : db.prepare('DELETE FROM doc_updates WHERE doc_id = ?');

      const candidates: Candidate[] = [];
      let savedBytes = 0;
      for (const { roomId, beforeBytes, updatedAt } of rows) {
        if (!isSessionDocRoomId(roomId)) continue;
        const base = readSnapshot.get(roomId);
        const updates = readUpdates.all(roomId);
        if (base) updates.unshift(base);
        let snapshot: Uint8Array;
        try {
          snapshot = shallowSnapshot(updates);
        } catch (cause) {
          throw new Error(`Cannot compact ${roomId}: ${String(cause)}`, { cause });
        }

        const afterBytes = Math.min(beforeBytes, snapshot.byteLength);
        candidates.push({ roomId, beforeBytes, afterBytes });
        if (afterBytes === beforeBytes) continue;
        savedBytes += beforeBytes - afterBytes;
        if (replace && deleteUpdates) {
          const digest = hasDigest ? [createHash('sha256').update(snapshot).digest('hex')] : [];
          replace.run(roomId, Buffer.from(snapshot), updatedAt, ...digest);
          deleteUpdates.run(roomId);
        }
      }
      const freeBytes =
        Number(db.pragma('freelist_count', { simple: true })) *
        Number(db.pragma('page_size', { simple: true }));
      return { candidates, savedBytes, freeBytes };
    });

    const { candidates, savedBytes, freeBytes } = dryRun ? compact() : compact.exclusive();
    if (dryRun) {
      return {
        candidates,
        beforeBytes: databaseBytesBefore,
        afterBytes: Math.max(0, databaseBytesBefore - savedBytes - freeBytes),
      };
    }

    const checkpoint = () => {
      const result = db.pragma('wal_checkpoint(TRUNCATE)') as { busy: number }[];
      if (result[0]?.busy !== 0) throw new Error('SQLite WAL checkpoint is busy');
    };
    try {
      checkpoint();
      if (savedBytes > 0 || freeBytes > 0) {
        db.exec('VACUUM');
        checkpoint();
      }
    } catch (cause) {
      throw new Error(
        `Snapshot transaction committed, but SQLite space reclamation failed: ${String(cause)}`,
        {
          cause,
        }
      );
    }
    return { candidates, beforeBytes: databaseBytesBefore, afterBytes: diskBytes(dbPath) };
  } finally {
    db.close();
  }
}
