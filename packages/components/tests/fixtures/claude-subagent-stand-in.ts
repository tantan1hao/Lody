import { RequestError, type AgentApp } from '../../../../apps/cli/node_modules/@agentclientprotocol/sdk';
import {
  LODY_EXTENSION_METHODS,
  type LodySubagentCancelRequest,
  type LodySubagentCancelResponse,
} from 'acp-extension-core';
import { z } from 'zod';

type ClaudeTaskSession = {
  query: { stopTask: (taskId: string) => Promise<unknown> };
  queryClosed?: boolean;
  liveBackgroundTasks: ReadonlyMap<string, { endedPerLevel?: 'ended' | 'sweep-armed' }>;
};

const cancelRequest = z.object({
  sessionId: z.string().refine((id) => id.trim().length > 0),
  taskId: z.string().refine((id) => id.trim().length > 0),
  reason: z.string().optional(),
});

export function registerClaudeSubagentCancel(
  app: AgentApp,
  getSession: (sessionId: string) => ClaudeTaskSession | undefined
): AgentApp {
  return app.onRequest<LodySubagentCancelRequest, LodySubagentCancelResponse>(
    LODY_EXTENSION_METHODS.subagentsCancel,
    cancelRequest,
    async ({ params: { sessionId, taskId } }) => {
      const session = getSession(sessionId);
      if (!session || session.queryClosed) {
        throw RequestError.resourceNotFound(sessionId);
      }
      const task = session.liveBackgroundTasks.get(taskId);
      if (!task || task.endedPerLevel) {
        throw RequestError.resourceNotFound(taskId);
      }
      await session.query.stopTask(taskId);
      return {};
    }
  );
}

export class Pushable<T> implements AsyncIterable<T> {
  private queue: T[] = [];
  private resolvers: ((value: IteratorResult<T>) => void)[] = [];
  private done = false;

  push(item: T) {
    if (this.resolvers.length > 0) {
      const resolve = this.resolvers.shift()!;
      resolve({ value: item, done: false });
    } else {
      this.queue.push(item);
    }
  }

  end() {
    this.done = true;
    while (this.resolvers.length > 0) {
      const resolve = this.resolvers.shift()!;
      resolve({ value: undefined as T, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.queue.length > 0) {
          const value = this.queue.shift()!;
          return Promise.resolve({ value, done: false });
        }
        if (this.done) {
          return Promise.resolve({ value: undefined as T, done: true });
        }
        return new Promise<IteratorResult<T>>((resolve) => {
          this.resolvers.push(resolve);
        });
      },
    };
  }
}
