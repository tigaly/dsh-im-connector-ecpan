import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Bounded lifecycle log of the Ecpan connector.
 *
 * The desktop host never writes `ctx.logger.warn` anywhere a human can read, so
 * an adapter that fails to connect leaves no trace at all — the Bots page only
 * says "offline". This module is the one durable channel for that class of
 * failure: a single append-only JSONL file under the host's logs directory.
 *
 * It is enabled inside the Electron host (where the gap exists) and can be
 * forced with `DSH_ECPAN_ADAPTER_LOG=1`. Plain Node runs — the unit tests —
 * stay silent so a test never writes into the user's log.
 *
 * Diagnostics are best-effort: every failure here is swallowed, because a
 * broken log must never take the connector down with it.
 */
const MAX_BYTES = 1024 * 1024;
const LOG_NAME = 'ecpan-adapter.log';

function enabled() {
  return Boolean(process.versions?.electron) || process.env.DSH_ECPAN_ADAPTER_LOG === '1';
}

function hostHome() {
  return process.env.DSH_HOME ?? 'D:\\DSH_HOME';
}

let logFile;

function logPath() {
  if (logFile !== undefined) return logFile;
  try {
    const directory = join(hostHome(), 'logs');
    mkdirSync(directory, { recursive: true });
    logFile = join(directory, LOG_NAME);
  } catch {
    logFile = null;
  }
  return logFile;
}

function rotate(path) {
  try {
    if (statSync(path).size < MAX_BYTES) return;
  } catch {
    return;
  }
  try {
    renameSync(path, `${path}.1`);
  } catch {
    // Best-effort: an unrenamable file is still better than no log at all.
  }
}

/** Serialize defensively: one unserializable field must not lose the whole line. */
function safeDetail(detail) {
  try {
    return JSON.parse(JSON.stringify(detail ?? {}));
  } catch {
    return { detail: String(detail) };
  }
}

/**
 * Append one lifecycle event.
 *
 * @param event dotted event name, e.g. `adapter.connect.failed`.
 * @param detail JSON-serializable context; errors are reduced by the caller.
 */
export function logDiagnostic(event, detail = {}) {
  if (!enabled()) return;
  const path = logPath();
  if (!path) return;
  rotate(path);
  const line = JSON.stringify({
    at: new Date().toISOString(),
    pid: process.pid,
    event,
    ...safeDetail(detail),
  });
  try {
    appendFileSync(path, `${line}\n`);
  } catch {
    // Never let diagnostics change connector behaviour.
  }
}

/** Reduce an error to the fields worth keeping in the log. */
export function describeError(error) {
  if (!error || typeof error !== 'object') return { message: String(error) };
  return {
    name: error.name,
    code: error.code,
    message: typeof error.message === 'string' ? error.message.slice(0, 600) : undefined,
    cause: error.cause ? describeError(error.cause) : undefined,
  };
}

/** Where this process would write, for a caller that wants to report it. */
export function diagnosticLogPath() {
  return logPath();
}
