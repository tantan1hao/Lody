import { z } from 'zod';

const session = { sessionId: z.string().trim().min(1) };
const task = { ...session, taskId: z.string().trim().min(1) };

export const BackgroundTaskControlRequestSchema = z.discriminatedUnion('action', [
  z.object({ ...session, action: z.literal('capabilities') }).strict(),
  z.object({ ...task, action: z.literal('stop') }).strict(),
  z
    .object({ ...task, action: z.literal('send'), text: z.string().trim().min(1).max(64_000) })
    .strict(),
]);

export const BackgroundTaskControlResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    canStop: z.boolean().optional(),
    canSend: z.boolean().optional(),
  }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);

export type BackgroundTaskControlRequest = z.infer<typeof BackgroundTaskControlRequestSchema>;
export type BackgroundTaskControlResponse = z.infer<typeof BackgroundTaskControlResponseSchema>;
