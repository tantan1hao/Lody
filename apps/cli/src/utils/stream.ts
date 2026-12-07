import type { Writable } from 'stream';
import { getLogger, type Logger } from './logger';

export class AgentStdinClosedBeforeWrite extends Error {}

/** Wait for the Node write callback before reporting a successful ACP write. */
export function createStdinWritableStream(stdin: Writable): WritableStream<Uint8Array> {
  stdin.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') {
      getLogger('stream').debug(`[stream] stdin error: ${error.message}`);
    }
  });
  return new WritableStream({
    write(chunk) {
      if (stdin.destroyed || !stdin.writable) {
        throw new AgentStdinClosedBeforeWrite('Agent stdin is closed');
      }
      return new Promise<void>((resolve, reject) => {
        try {
          stdin.write(chunk, (error) => (error ? reject(error) : resolve()));
        } catch (error) {
          reject(
            new AgentStdinClosedBeforeWrite('Agent stdin rejected the write', { cause: error })
          );
        }
      });
    },
    close() {
      if (!stdin.destroyed) stdin.end();
    },
  });
}

/**
 * Creates a ReadableStream from a Node.js Readable stream with buffering to prevent data loss.
 *
 * This handles the race condition where:
 * 1. The Node.js stream starts emitting data immediately after spawn
 * 2. But ReadableStream.start() is called asynchronously
 *
 * Data emitted before start() is called is buffered and flushed when the stream is ready.
 *
 * @param stdout - The Node.js Readable stream to read from
 * @returns A Web ReadableStream that buffers early data
 */
export function createStdoutReadableStream(
  stdout: NodeJS.ReadableStream
): ReadableStream<Uint8Array> {
  // Buffer any data received before the ReadableStream is ready to consume it
  const bufferedChunks: Buffer[] = [];
  let streamStarted = false;
  let pendingController: ReadableStreamDefaultController<Uint8Array> | null = null;
  let stdoutEnded = false;
  let canceled = false;

  stdout.on('data', (chunk: Buffer) => {
    if (canceled) return;
    if (streamStarted && pendingController) {
      pendingController.enqueue(chunk);
    } else {
      bufferedChunks.push(chunk);
    }
  });

  stdout.on('end', () => {
    stdoutEnded = true;
    if (streamStarted && pendingController) {
      pendingController.close();
      pendingController = null;
    }
  });

  return new ReadableStream<Uint8Array>({
    start(controller) {
      pendingController = controller;
      // Flush any buffered data that arrived before the stream was ready
      for (const chunk of bufferedChunks) {
        controller.enqueue(chunk);
      }
      bufferedChunks.length = 0;
      streamStarted = true;

      // If stdout already ended before we started, close the controller
      if (stdoutEnded) {
        controller.close();
        pendingController = null;
      }
    },
    cancel() {
      canceled = true;
      pendingController = null;
      bufferedChunks.length = 0;
    },
  });
}

/**
 * Options for creating a logged ndjson stream.
 */
export interface LoggedNdJsonStreamOptions {
  /** Logger to use for logging messages */
  logger: Logger;
  /** Session ID for log prefixing */
  sessionId: string;
  /** Whether to log full message content (may be verbose) */
  logFullContent?: boolean;
}

/**
 * ACP message type for logging purposes.
 * This is a simplified version for logging - the actual SDK uses more specific types.
 */
interface AcpMessageForLogging {
  jsonrpc?: string;
  method?: string;
  id?: string | number | null;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

/**
 * Wraps the ACP SDK's ndJsonStream to add logging of sent/received messages.
 * This is critical for debugging initialization hangs where we need to see
 * if messages are being sent and received properly.
 *
 * @param ndJsonStreamFn - The original ndJsonStream function from the SDK
 * @param output - The writable stream to send encoded messages to
 * @param input - The readable stream to receive encoded messages from
 * @param options - Logging options
 * @returns A Stream for bidirectional ACP communication with logging
 */
export function createLoggedNdJsonStream<
  TStream extends { readable: ReadableStream<unknown>; writable: WritableStream<unknown> },
>(
  ndJsonStreamFn: (
    output: WritableStream<Uint8Array>,
    input: ReadableStream<Uint8Array>
  ) => TStream,
  output: WritableStream<Uint8Array>,
  input: ReadableStream<Uint8Array>,
  options: LoggedNdJsonStreamOptions
): TStream {
  const { logger, sessionId, logFullContent = false } = options;

  // Create the underlying stream
  const baseStream = ndJsonStreamFn(output, input);

  // Wrap the writable stream to log outgoing messages
  const loggedWritable = new WritableStream<unknown>({
    async write(message) {
      const msg = message as AcpMessageForLogging;
      if (msg.method) {
        logger.debug(
          `[${sessionId}] ACP >>> ${msg.method} (id=${msg.id ?? 'notification'})${
            logFullContent ? ` ${JSON.stringify(message)}` : ''
          }`
        );
      } else if (msg.id !== undefined && msg.id !== null) {
        const status = msg.error ? 'error' : 'result';
        logger.debug(
          `[${sessionId}] ACP >>> response (id=${msg.id} ${status})${
            logFullContent ? ` ${JSON.stringify(message)}` : ''
          }`
        );
      }
      const writer = baseStream.writable.getWriter();
      try {
        await writer.write(message);
      } finally {
        writer.releaseLock();
      }
    },
    close() {
      logger.debug(`[${sessionId}] ACP writable stream closed`);
    },
  });

  // Wrap the readable stream to log incoming messages
  const loggedReadable = new ReadableStream<unknown>({
    async start(controller) {
      const reader = baseStream.readable.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) {
            logger.debug(`[${sessionId}] ACP readable stream ended`);
            controller.close();
            break;
          }
          if (value) {
            const msg = value as AcpMessageForLogging;
            if (msg.method) {
              logger.debug(
                `[${sessionId}] ACP <<< ${msg.method} (id=${msg.id ?? 'notification'})${
                  logFullContent ? ` ${JSON.stringify(value)}` : ''
                }`
              );
            } else if (msg.id !== undefined && msg.id !== null) {
              const status = msg.error ? 'error' : 'result';
              logger.debug(
                `[${sessionId}] ACP <<< response (id=${msg.id} ${status})${
                  logFullContent ? ` ${JSON.stringify(value)}` : ''
                }`
              );
            }
            controller.enqueue(value);
          }
        }
      } catch (err) {
        logger.error(`[${sessionId}] ACP readable stream error: ${err}`);
        controller.error(err);
      } finally {
        reader.releaseLock();
      }
    },
  });

  // Cast to TStream - we preserve the same type but with logging wrappers
  return { readable: loggedReadable, writable: loggedWritable } as TStream;
}
