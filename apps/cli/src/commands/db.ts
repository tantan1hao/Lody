import { lstatSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { getInstallationProfile, getLodyDataDir } from '@lody/shared/node/installation-profile';
import { isLocalWorkspaceId } from '@lody/shared/platform-kind';
import { Command, InvalidArgumentError, Option } from 'commander';
import { formatErrorMessage } from '@/utils/format-error';

const BYTES_PER_MIB = 1024 ** 2;

function parseThresholdBytes(value: string): number {
  const bytes = Math.round(Number(value) * BYTES_PER_MIB);
  if (!/^\d+(?:\.\d+)?$/.test(value) || !Number.isSafeInteger(bytes) || bytes < 1) {
    throw new InvalidArgumentError(
      'Expected a positive size in MiB that rounds to a safe byte count.'
    );
  }
  return bytes;
}

function findRepoPaths(repoRoot: string): string[] {
  const root = lstatSync(repoRoot, { throwIfNoEntry: false });
  if (!root) return [];
  if (!root.isDirectory()) {
    throw new Error(`Expected a local repository directory at ${repoRoot}`);
  }

  return readdirSync(repoRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(repoRoot, entry.name, 'repo.sqlite3'))
    .filter((dbPath) => lstatSync(dbPath, { throwIfNoEntry: false })?.isFile())
    .sort();
}

export const dbCommand = new Command('db').description('Maintain local Lody databases').addCommand(
  new Command('compact')
    .description('Compact session history in the active installation’s local databases')
    .addOption(
      new Option('--threshold-mb <size>', 'Minimum session document size in MiB')
        .default(10 * BYTES_PER_MIB, '10')
        .argParser(parseThresholdBytes)
    )
    .option(
      '--dry-run',
      'List candidate documents and estimated savings without changing the database'
    )
    .addHelpText(
      'after',
      '\nOnly the local installation platform supports writing compacted snapshots.\n' +
        'Only local workspace repositories are eligible for writes.\n' +
        'Other installation platforms can use --dry-run for a read-only estimate.\n' +
        'Loro shallow snapshots are incompatible with concurrent remote updates.\n' +
        'Before compacting, quit Lody Desktop and stop the Lody daemon. Keep a backup of the\n' +
        'repository directory. Compaction permanently truncates CRDT edit history.'
    )
    .action(
      async ({
        thresholdMb: thresholdBytes,
        dryRun = false,
      }: {
        thresholdMb: number;
        dryRun?: boolean;
      }) => {
        let target = 'local Lody databases';
        try {
          const { platform } = getInstallationProfile();
          if (platform !== 'local') {
            const reason = `Installation platform "${platform}" is read-only for compaction because Loro shallow snapshots are incompatible with concurrent remote updates.`;
            if (!dryRun) throw new Error(`${reason} Use --dry-run to estimate savings.`);
            console.log(reason);
          }
          const repoRoot = path.join(getLodyDataDir(platform), 'loro-repo');
          target = repoRoot;
          const dbPaths = findRepoPaths(repoRoot);
          if (dbPaths.length === 0) {
            console.log(`No Loro repositories found under ${repoRoot}.`);
            return;
          }

          // The shared one-shot runtime can sync server time and initialize analytics.
          const { compactLoroRepo } = await import('@/lib/loro/compact-repo');
          for (const dbPath of dbPaths) {
            target = dbPath;
            // Self-hosted and local installations share the default data directory.
            if (!dryRun && !isLocalWorkspaceId(path.basename(path.dirname(dbPath)))) {
              console.error(
                `Skipping ${dbPath}: this is not a local workspace. Use --dry-run to estimate savings.`
              );
              process.exitCode = 1;
              continue;
            }
            const { candidates, beforeBytes, afterBytes } = compactLoroRepo(dbPath, {
              thresholdBytes,
              dryRun,
            });
            const estimate = dryRun ? ' (estimated)' : '';
            console.log(
              `${dbPath}: ${candidates.length} candidate(s), ${beforeBytes} -> ${afterBytes} bytes on disk including WAL${estimate}`
            );
            for (const candidate of candidates) {
              console.log(
                `  ${candidate.roomId}: ${candidate.beforeBytes} -> ${candidate.afterBytes} bytes${estimate}`
              );
            }
          }
        } catch (error) {
          console.error(`Compaction failed for ${target}: ${formatErrorMessage(error)}`);
          process.exitCode = 1;
        }
      }
    )
);
