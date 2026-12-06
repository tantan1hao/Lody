import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { useStore } from 'jotai';
import { dataSaverAtom } from '@/atoms/control-connection';
import {
  BACKGROUND_TASK_OUTPUT_BYTES,
  type BackgroundTaskControlRequest,
  type BackgroundTaskControlResponse,
  type FilePreviewV3Digest,
  type FilePreviewV3Request,
  type FilePreviewV3Response,
  type SessionId,
} from '@lody/shared';
import { decodeFilePreviewText } from '@/lib/code-collab-session-file-provider';

export type RequestBackgroundTaskOutputFile = (
  request: Omit<FilePreviewV3Request, 'v'>
) => Promise<FilePreviewV3Response>;

export type RequestTaskControl = (
  request: BackgroundTaskControlRequest
) => Promise<BackgroundTaskControlResponse>;

const POLL_MS = 2_000;
const DATA_SAVER_POLL_MS = 10_000;

function scheduleOutputPoll(store: ReturnType<typeof useStore>, poll: () => void) {
  let timer: number;
  const schedule = () => {
    const interval = store.get(dataSaverAtom) ? DATA_SAVER_POLL_MS : POLL_MS;
    timer = window.setTimeout(() => {
      poll();
      schedule();
    }, interval);
  };
  schedule();
  return () => window.clearTimeout(timer);
}
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

function keepOutputTail(text: string): string {
  const bytes = encoder.encode(text);
  if (bytes.length <= BACKGROUND_TASK_OUTPUT_BYTES) return text;
  let start = bytes.length - BACKGROUND_TASK_OUTPUT_BYTES;
  // Discard the leading partial code point if the cut lands inside one.
  while (((bytes[start] ?? 0) & 0xc0) === 0x80) start++;
  return decoder.decode(bytes.subarray(start));
}

export function useNativeBackgroundTaskOutput(
  sessionId: SessionId,
  taskId: string | undefined,
  request: RequestTaskControl | undefined,
  isVisible: () => boolean
) {
  const store = useStore();
  const inFlight = useRef<Promise<void> | undefined>(undefined);
  const [snapshot, setSnapshot] = useState<{
    sessionId: SessionId;
    taskId: string;
    request: RequestTaskControl;
    text: string;
    error?: string;
  }>();

  useEffect(() => {
    setSnapshot(undefined);
    if (!taskId || !request) return;
    let active = true;
    let cursor: number | undefined;
    let text = '';
    const identity = { sessionId, taskId, request };

    const read = async () => {
      try {
        const result = await request({
          action: 'output',
          sessionId,
          taskId,
          ...(cursor === undefined ? {} : { cursor }),
        });
        if (!active) return;
        if (!result.ok) {
          setSnapshot({ ...identity, text, error: result.error });
          return;
        }
        if (!result.output) {
          setSnapshot({ ...identity, text, error: 'unavailable' });
          return;
        }
        const output = result.output;
        cursor = output.cursor;
        if (output.reset || output.text) {
          text = keepOutputTail(output.reset ? output.text : text + output.text);
        }
        setSnapshot({ ...identity, text });
      } catch {
        if (active) setSnapshot({ ...identity, text, error: 'unavailable' });
      }
    };

    const poll = () => {
      if (!active || inFlight.current || !isVisible()) return;
      inFlight.current = read().finally(() => {
        inFlight.current = undefined;
      });
    };

    // A previous selection's request still owns the slot until it settles.
    if (inFlight.current) void inFlight.current.then(poll);
    else poll();
    const stopPolling = scheduleOutputPoll(store, poll);
    return () => {
      active = false;
      stopPolling();
    };
  }, [isVisible, request, sessionId, store, taskId]);

  return snapshot?.sessionId === sessionId &&
    snapshot.taskId === taskId &&
    snapshot.request === request
    ? snapshot
    : undefined;
}

const toolEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('tool_use'),
    id: z.string(),
    name: z.string(),
    input: z.unknown(),
  }),
  z.object({
    type: z.literal('tool_result'),
    tool_use_id: z.string(),
    content: z.unknown(),
  }),
]);
const transcriptEntrySchema = z.object({
  message: z.object({ content: z.array(z.unknown()) }).optional(),
  content: z.unknown(),
});
const textBlockSchema = z.object({ type: z.literal('text'), text: z.string() });

type ToolStep = { id: string; name: string; input?: string; result?: string };

function summarize(value: unknown): string | undefined {
  const text = (typeof value === 'string' ? value : JSON.stringify(value))
    ?.replace(/\s+/g, ' ')
    .trim();
  if (!text) return undefined;
  return text.length > 240 ? `${text.slice(0, 239)}…` : text;
}

export function recentBackgroundTaskSteps(text: string): ToolStep[] {
  const steps = new Map<string, ToolStep>();
  for (const line of text.split('\n')) {
    if (!line.trimStart().startsWith('{')) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      // A rolling tail can start or end in the middle of a JSONL record.
      continue;
    }
    const entry = transcriptEntrySchema.safeParse(record);
    if (!entry.success) continue;
    const { message, content } = entry.data;
    const blocks = message?.content ?? (Array.isArray(content) ? content : [record]);
    for (const block of blocks) {
      const event = toolEventSchema.safeParse(block);
      if (!event.success) continue;
      if (event.data.type === 'tool_use') {
        const { id, name, input } = event.data;
        steps.set(id, { id, name, input: summarize(input) });
        continue;
      }
      const { tool_use_id: toolUseId, content: resultContent } = event.data;
      const step = steps.get(toolUseId);
      if (!step) continue;
      const plainText = Array.isArray(resultContent)
        ? resultContent
            .flatMap((value) => {
              const textBlock = textBlockSchema.safeParse(value);
              return textBlock.success ? [textBlock.data.text] : [];
            })
            .join(' ')
        : undefined;
      step.result = summarize(plainText || resultContent);
    }
  }
  return Array.from(steps.values()).slice(-10);
}

export function useBackgroundTaskOutput(
  sessionId: SessionId,
  path: string | undefined,
  running: boolean,
  request: RequestBackgroundTaskOutputFile | undefined
) {
  const store = useStore();
  const [snapshot, setSnapshot] = useState<{
    path: string;
    text?: string;
    error?: string;
    code?: 'file_not_found' | 'not_a_file' | 'permission_denied' | 'too_large' | 'binary';
  }>();

  useEffect(() => {
    if (!path || !request) return;
    let active = true;
    let reading = false;
    let digest: FilePreviewV3Digest | undefined;

    const read = async () => {
      if (reading) return;
      reading = true;
      try {
        const result = await request({ sessionId, path, knownDigest: digest });
        if (!active || result.status === 'unchanged') return;
        if (result.status === 'error') {
          digest = undefined;
          setSnapshot({ path, error: result.message, code: result.code });
        } else if (result.kind === 'text') {
          const text = await decodeFilePreviewText(result);
          if (!active) return;
          digest = result.digest;
          setSnapshot({ path, text });
        } else {
          digest = undefined;
          setSnapshot({ path, error: 'binary', code: 'binary' });
        }
      } catch {
        if (active) setSnapshot({ path, error: 'unavailable' });
        digest = undefined;
      } finally {
        reading = false;
      }
    };

    void read();
    const stopPolling = running ? scheduleOutputPoll(store, () => void read()) : undefined;
    return () => {
      active = false;
      stopPolling?.();
    };
  }, [path, request, running, sessionId, store]);

  return request && path && snapshot?.path === path ? snapshot : undefined;
}
