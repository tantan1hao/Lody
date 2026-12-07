// Preloaded only in the isolated daemon. Intercept the fixture child's actual
// stdin write, leaving initialization, cancellation and daemon recovery real.
import { ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { isMainThread, threadId } from 'node:worker_threads';

const [agentPath, controlDir, logPath] = JSON.parse(process.env.LODY_MSG_DELIVERY_FAULTS);
const record = (event, fields = {}) =>
  appendFileSync(logPath, JSON.stringify({ ts: new Date().toISOString(), event, pid: process.pid, ...fields }) + '\n');

const writeFault = join(controlDir, 'fail-prompt-write');
const spawn = ChildProcess.prototype.spawn;
ChildProcess.prototype.spawn = function (options) {
  const outcome = spawn.call(this, options);
  if (!options.args.includes(agentPath) || !this.stdin) return outcome;
  const write = this.stdin.write;
  this.stdin.write = function (chunk, ...args) {
    if (existsSync(writeFault)) {
      const text = ArrayBuffer.isView(chunk) ? Buffer.from(chunk).toString('utf8') : String(chunk);
      const marker = readFileSync(writeFault, 'utf8').trim();
      if (marker && text.includes('"method":"session/prompt"') && text.includes(marker)) {
        record('prompt_write_failed', { marker });
        throw Object.assign(new Error(`Fixture rejected ACP stdin write: ${marker}`), { code: 'EIO' });
      }
    }
    return write.call(this, chunk, ...args);
  };
  return outcome;
};

// Workers inherit --import and share the daemon PID. Only the main thread
// may consume the crash trigger and exercise the CLI's fatal shutdown.
if (isMainThread) {
  const crashFile = join(controlDir, `uncaught-${process.pid}`);
  setInterval(() => {
    if (!existsSync(crashFile)) return;
    const marker = readFileSync(crashFile, 'utf8').trim();
    unlinkSync(crashFile);
    process.nextTick(() => {
      record('uncaught_exception_injected', {
        marker,
        threadId,
        exceptionHandlers: process.listenerCount('uncaughtException'),
        hasCaptureCallback: process.hasUncaughtExceptionCaptureCallback(),
      });
      throw new Error(`Fixture uncaught exception: ${marker}`);
    });
  }, 50).unref();

  process.on('uncaughtExceptionMonitor', (error, origin) => {
    const prefix = 'Fixture uncaught exception: ';
    if (error.message.startsWith(prefix)) {
      record('uncaught_exception_observed', { marker: error.message.slice(prefix.length), origin, threadId });
    }
  });
}
