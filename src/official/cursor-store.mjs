import { createHash } from 'node:crypto';
import { normalizeEcpanCursor } from '../provider/cursor-store.mjs';

export const ECPAN_CURSOR_DOMAIN_NAME = 'im_connector_ecpan_cursors';
export const ECPAN_CURSOR_RECORD_VERSION = 1;

const APP_ID_PATTERN = /^local-[a-f0-9]{24}$/;

function cursorError(code, message, options) {
  return Object.assign(new Error(message, options), { code });
}

function assertAppId(value) {
  if (typeof value !== 'string' || !APP_ID_PATTERN.test(value)) {
    throw cursorError('ecpan-cursor-account-invalid', 'Ecpan cursor storage requires the provisioned hashed appId.');
  }
  return value;
}

/** Per-record backends require [a-zA-Z0-9_-]+; hash the chat id to meet it. */
export function ecpanCursorKey(appId, chatId) {
  if (typeof chatId !== 'string' || !chatId || chatId.trim() !== chatId) {
    throw cursorError('ecpan-cursor-invalid', 'Ecpan cursor storage requires a valid chat id.');
  }
  const chatDigest = createHash('sha256').update(chatId).digest('hex');
  return `${assertAppId(appId)}-${chatDigest}`;
}

function parseStoredCursor(value) {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).sort().join(',') !== 'appId,baselineOnly,chatId,messageId,sentAt,version'
      || value.version !== ECPAN_CURSOR_RECORD_VERSION) {
      throw new TypeError('unsupported Ecpan cursor record');
    }
    const cursor = normalizeEcpanCursor({
      chatId: value.chatId,
      messageId: value.messageId,
      sentAt: value.sentAt,
      baselineOnly: value.baselineOnly,
    });
    return { version: ECPAN_CURSOR_RECORD_VERSION, appId: assertAppId(value.appId), ...cursor };
  } catch (error) {
    throw cursorError('ecpan-cursor-invalid', 'Stored Ecpan cursor does not match schema version 1.', {
      cause: error,
    });
  }
}

const storedCursorSchema = Object.freeze({
  parse: parseStoredCursor,
  safeParse(value) {
    try {
      return { success: true, data: parseStoredCursor(value) };
    } catch (error) {
      return { success: false, error };
    }
  },
});

/**
 * Version 1 is the initial schema, so no compatible older version is admitted.
 * A future incompatible change must bump the domain version; compatible record
 * additions can use compatibleVersions plus a parser that accepts both shapes.
 */
export const ECPAN_CURSOR_DOMAIN = Object.freeze({
  name: ECPAN_CURSOR_DOMAIN_NAME,
  version: 1,
  layout: 'per-record',
  tables: Object.freeze({
    cursors: Object.freeze({ valueSchema: storedCursorSchema }),
  }),
});

// DomainFacility deliberately permits only one open handle for a domain name.
// Proxy objects do not have stable identity, so the fixed domain name owns one
// process-wide entry rather than keying a WeakMap by the facility proxy.
let domainEntry = null;

async function acquireDomain(storageDomain) {
  for (;;) {
    if (!domainEntry) {
      domainEntry = { users: 0, opening: null, closing: null };
    }
    const entry = domainEntry;
    if (entry.closing) {
      try { await entry.closing; } catch { /* a later open may still succeed */ }
      continue;
    }
    entry.users += 1;
    try {
      entry.opening ??= storageDomain.open(ECPAN_CURSOR_DOMAIN);
      return { entry, domain: await entry.opening };
    } catch (error) {
      try { await releaseDomain(entry); } catch { /* preserve the open failure */ }
      throw error;
    }
  }
}

function releaseDomain(entry) {
  entry.users = Math.max(0, entry.users - 1);
  if (entry.users > 0 || entry.closing) return entry.closing ?? Promise.resolve();
  entry.closing = (async () => {
    try {
      const domain = await entry.opening;
      await domain?.close();
    } finally {
      if (domainEntry === entry) domainEntry = null;
    }
  })();
  return entry.closing;
}

class OfficialCursorStore {
  #entry;
  #domain;
  #appId;
  #closing = null;

  constructor(entry, domain, appId) {
    this.#entry = entry;
    this.#domain = domain;
    this.#appId = appId;
  }

  #assertOpen() {
    if (this.#closing) {
      throw cursorError('ecpan-cursor-store-closed', 'Ecpan cursor store is closed.');
    }
  }

  async load() {
    this.#assertOpen();
    const cursors = [];
    for (const [key, record] of this.#domain.table('cursors').entries()) {
      // Detect a corrupt alias rather than accidentally applying one account's
      // position to another, even when the record itself is schema-valid.
      if (key !== ecpanCursorKey(record.appId, record.chatId)) {
        throw cursorError('ecpan-cursor-account-mismatch', 'Stored Ecpan cursor key does not match its account partition.');
      }
      if (record.appId !== this.#appId) continue;
      cursors.push(normalizeEcpanCursor({
        chatId: record.chatId,
        messageId: record.messageId,
        sentAt: record.sentAt,
        baselineOnly: record.baselineOnly,
      }));
    }
    return cursors;
  }

  save(value) {
    this.#assertOpen();
    const cursor = normalizeEcpanCursor(value);
    const record = {
      version: ECPAN_CURSOR_RECORD_VERSION,
      appId: this.#appId,
      ...cursor,
    };
    return this.#domain.table('cursors').put(ecpanCursorKey(this.#appId, cursor.chatId), record);
  }

  close() {
    this.#closing ??= releaseDomain(this.#entry);
    return this.#closing;
  }
}

/** Open an account-scoped view over the official DSH storageDomain facility. */
export async function openOfficialCursorStore(storageDomain, appId) {
  if (!storageDomain || typeof storageDomain.open !== 'function') {
    throw new TypeError('Ecpan official cursor storage requires ctx.storageDomain.');
  }
  const accountId = assertAppId(appId);
  const { entry, domain } = await acquireDomain(storageDomain);
  return new OfficialCursorStore(entry, domain, accountId);
}
