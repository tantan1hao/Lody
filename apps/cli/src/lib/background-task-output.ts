import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { BACKGROUND_TASK_OUTPUT_BYTES } from '@lody/shared';

async function resolveClaudeTaskOutput(path: string): Promise<string> {
  const uid = process.getuid?.();
  const taskId = basename(path).match(/^([\w-]+)\.output$/)?.[1];
  if (uid === undefined || !isAbsolute(path) || !taskId || basename(dirname(path)) !== 'tasks') {
    throw new Error('Invalid Claude task output file.');
  }
  const parent = await realpath(dirname(path));
  const temporaryRoots = await Promise.all(
    [...new Set([tmpdir(), '/tmp'])].map((root) => realpath(root).catch(() => undefined))
  );
  if (!temporaryRoots.some((root) => root && relative(root, parent).startsWith(`claude-${uid}/`))) {
    throw new Error('Task output is outside the Claude temporary directory.');
  }
  const declared = join(parent, basename(path));
  const target = await realpath(declared);
  if (target === declared) return target;

  // Claude's subagent output can link to its JSONL transcript.
  const transcripts = await realpath(join(homedir(), '.claude', 'projects'));
  const transcript = relative(transcripts, target);
  if (
    !transcript ||
    isAbsolute(transcript) ||
    transcript.startsWith('../') ||
    basename(target) !== `agent-${taskId}.jsonl`
  ) {
    throw new Error('Task output points outside the Claude subagent transcript.');
  }
  return target;
}

function completeUtf8Length(buffer: Buffer): number {
  let start = buffer.length - 1;
  while (start >= buffer.length - 4 && ((buffer[start] ?? 0) & 0xc0) === 0x80) start--;
  const lead = buffer[start];
  if (lead === undefined) return buffer.length;
  const expected =
    lead >= 0xf0 && lead <= 0xf4
      ? 4
      : lead >= 0xe0 && lead <= 0xef
        ? 3
        : lead >= 0xc2 && lead <= 0xdf
          ? 2
          : 1;
  return buffer.length - start < expected ? start : buffer.length;
}

/** Read a bounded delta from a source resolved from the owning session's task record. */
export async function readBackgroundTaskOutput(path: string, cursor?: number) {
  const target = await resolveClaudeTaskOutput(path);
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.()) {
      throw new Error('Task output is not a regular file owned by the daemon user.');
    }
    const tail = Math.max(0, stat.size - BACKGROUND_TASK_OUTPUT_BYTES);
    const reset = cursor === undefined || cursor < tail || cursor > stat.size;
    const start = reset ? tail : cursor;
    const buffer = Buffer.alloc(stat.size - start);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
    const length = completeUtf8Length(buffer.subarray(0, bytesRead));
    return { text: buffer.toString('utf8', 0, length), cursor: start + length, reset };
  } finally {
    await file.close();
  }
}
