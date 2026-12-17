import { createHash } from 'node:crypto';

/**
 * Durable units of the `ecpanMessaging` service.
 *
 * Two tables, both keyed by hashed ids because the official per-record backend
 * makes every key a path segment (`[a-zA-Z0-9_-]+`) while chat ids, user ids and
 * idempotency keys may carry `.` `:` `@`. Hashing keeps the mapping injective and
 * keeps a caller-controlled string out of the file layout; the raw ids stay in
 * the record for reconciliation.
 *
 *   targets  — the delivery ledger. A chat is addressable for a bot only when a
 *              record exists here (the "access.chats is not a contact list"
 *              decision), so this table is the authority on both ownership and
 *              first-contact capability.
 *   receipts — the send ledger and idempotency barrier. A record is written as
 *              `pending` before any platform I/O and settled afterwards, so a
 *              replay of one operation id can never dispatch twice.
 */
export const ECPAN_MESSAGING_DOMAIN_NAME = 'ecpan_messaging';
export const ECPAN_MESSAGING_RECORD_VERSION = 1;

const BOT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const USER_CHAT_ID_PATTERN = /^u[A-Za-z0-9._:@-]{1,127}$/u;
const OUTCOMES = new Set(['sent', 'failed', 'unknown', 'partial']);

const TARGET_KEYS = ['botId', 'createdAt', 'kind', 'name', 'route', 'targetId', 'updatedAt', 'version'];
const RECEIPT_RECORD_KEYS = [
  'botId', 'conversationId', 'failure', 'fingerprint', 'operationId', 'receipt', 'startedAt', 'state',
  'targetId', 'version',
];
const RECEIPT_KEYS = [
  'botId', 'channel', 'completedAt', 'conversationId', 'messageId', 'outcome',
  'providerMessageIds', 'receiptId', 'requestId', 'startedAt', 'targetId', 'version',
];
// `text` and `attachments` exist only on media receipts (`docs/MIGRATION.md` §3):
// a text-only receipt has neither, and a media receipt without text has `text: null`.
const RECEIPT_MEDIA_KEYS = ['attachments', 'text'];
const RECEIPT_OPTIONAL_KEYS = ['cleanupPending', 'pending'];
const ATTACHMENT_KEYS = [
  'fileName', 'kind', 'mediaType', 'messageId', 'providerMessageIds', 'sha256', 'size', 'verifiedInHistory',
];

function storeError(code, message, options) {
  return Object.assign(new Error(message, options), { code });
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sameKeys(value, keys) {
  return Object.keys(value).sort().join(',') === [...keys].sort().join(',');
}

/** Required keys all present, and nothing beyond the allowed set. */
function allowedKeys(value, keys, optional = []) {
  const allowed = new Set([...keys, ...optional]);
  return keys.every((key) => Object.hasOwn(value, key))
    && Object.keys(value).every((key) => allowed.has(key));
}

function unsupported(kind) {
  return new TypeError(`Unsupported Ecpan messaging ${kind} record.`);
}

function timestampOf(value, field) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new TypeError(`Ecpan messaging ${field} must be an ISO timestamp.`);
  }
  return value;
}

function identifierOf(value, field, maximum = 512) {
  if (typeof value !== 'string' || !value || value.length > maximum
    || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(value)) {
    throw new TypeError(`Ecpan messaging ${field} is not a valid identifier.`);
  }
  return value;
}

function idListOf(value, field) {
  if (!Array.isArray(value) || value.length > 64) {
    throw new TypeError(`Ecpan messaging ${field} must be a list of at most 64 ids.`);
  }
  const ids = value.map((id) => identifierOf(id, field, 256));
  if (new Set(ids).size !== ids.length) {
    throw new TypeError(`Ecpan messaging ${field} must not repeat an id.`);
  }
  return ids;
}

function parseTargetRecord(value) {
  if (!isPlainObject(value) || !sameKeys(value, TARGET_KEYS)
    || value.version !== ECPAN_MESSAGING_RECORD_VERSION) {
    throw unsupported('target');
  }
  if (typeof value.botId !== 'string' || !BOT_ID_PATTERN.test(value.botId)) throw unsupported('target');
  if (typeof value.targetId !== 'string' || !USER_CHAT_ID_PATTERN.test(value.targetId)) throw unsupported('target');
  if (value.kind !== 'user') throw unsupported('target');
  if (value.name !== null && (typeof value.name !== 'string' || !value.name.trim())) throw unsupported('target');
  if (!isPlainObject(value.route) || !sameKeys(value.route, ['chatId'])
    || value.route.chatId !== value.targetId) {
    throw unsupported('target');
  }
  return {
    version: ECPAN_MESSAGING_RECORD_VERSION,
    botId: value.botId,
    targetId: value.targetId,
    kind: 'user',
    name: value.name === null ? null : value.name,
    route: { chatId: value.route.chatId },
    createdAt: timestampOf(value.createdAt, 'target.createdAt'),
    updatedAt: timestampOf(value.updatedAt, 'target.updatedAt'),
  };
}

function parseTextReceipt(value) {
  if (value === null) return null;
  if (!isPlainObject(value) || !sameKeys(value, ['messageId', 'providerMessageIds'])) {
    throw unsupported('receipt');
  }
  return {
    messageId: identifierOf(value.messageId, 'receipt.text.messageId', 256),
    providerMessageIds: idListOf(value.providerMessageIds, 'receipt.text.providerMessageIds'),
  };
}

function parseAttachmentReceipt(value) {
  if (!isPlainObject(value) || !sameKeys(value, ATTACHMENT_KEYS)) throw unsupported('receipt');
  if (!['image', 'file'].includes(value.kind)) throw unsupported('receipt');
  if (!Number.isSafeInteger(value.size) || value.size < 1) throw unsupported('receipt');
  if (typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(value.sha256)) throw unsupported('receipt');
  if (typeof value.verifiedInHistory !== 'boolean') throw unsupported('receipt');
  const messageId = value.messageId === null
    ? null : identifierOf(value.messageId, 'receipt.attachments.messageId', 256);
  const providerMessageIds = idListOf(value.providerMessageIds, 'receipt.attachments.providerMessageIds');
  if (value.verifiedInHistory === true && messageId === null) throw unsupported('receipt');
  return {
    kind: value.kind,
    fileName: identifierOf(value.fileName, 'receipt.attachments.fileName', 512),
    mediaType: identifierOf(value.mediaType, 'receipt.attachments.mediaType', 128),
    size: value.size,
    sha256: value.sha256,
    messageId,
    providerMessageIds,
    verifiedInHistory: value.verifiedInHistory,
  };
}

/**
 * Validate one persisted receipt against the contract in `docs/MIGRATION.md` §3.
 *
 * The cross-field invariants are part of the contract, not decoration: rdmgmt
 * refuses a media receipt whose text id is not part of `providerMessageIds` or
 * whose attachment list is shorter than the draft, and it treats that refusal as
 * an unknown outcome for the whole daily report.
 */
export function parseReceiptValue(value) {
  if (!isPlainObject(value) || !allowedKeys(value, RECEIPT_KEYS, [...RECEIPT_OPTIONAL_KEYS, ...RECEIPT_MEDIA_KEYS])
    || value.version !== 1) {
    throw unsupported('receipt');
  }
  if (value.channel !== 'ecpan') throw unsupported('receipt');
  if (!OUTCOMES.has(value.outcome)) throw unsupported('receipt');
  const receiptId = identifierOf(value.receiptId, 'receipt.receiptId', 128);
  const requestId = identifierOf(value.requestId, 'receipt.requestId', 128);
  if (typeof value.botId !== 'string' || !BOT_ID_PATTERN.test(value.botId)) throw unsupported('receipt');
  if (typeof value.targetId !== 'string' || !USER_CHAT_ID_PATTERN.test(value.targetId)) throw unsupported('receipt');
  const conversationId = identifierOf(value.conversationId, 'receipt.conversationId', 512);
  const providerMessageIds = idListOf(value.providerMessageIds, 'receipt.providerMessageIds');
  const messageId = value.messageId === null ? null : identifierOf(value.messageId, 'receipt.messageId', 256);
  if (messageId !== (providerMessageIds.at(-1) ?? null)) throw unsupported('receipt');
  if (value.outcome === 'sent' && providerMessageIds.length < 1) throw unsupported('receipt');
  // Media receipts carry both keys or neither, and a media receipt without text
  // must say so explicitly rather than omitting the key.
  const media = Object.hasOwn(value, 'attachments');
  if (media !== Object.hasOwn(value, 'text')) throw unsupported('receipt');
  const text = media ? parseTextReceipt(value.text) : null;
  if (text) {
    if (!providerMessageIds.includes(text.messageId)) throw unsupported('receipt');
    if (text.providerMessageIds.some((id) => !providerMessageIds.includes(id))) throw unsupported('receipt');
  }
  if (media && (!Array.isArray(value.attachments) || value.attachments.length > 8)) throw unsupported('receipt');
  const attachments = media ? value.attachments.map(parseAttachmentReceipt) : [];
  for (const attachment of attachments) {
    if (attachment.providerMessageIds.some((id) => !providerMessageIds.includes(id))) throw unsupported('receipt');
  }
  return {
    version: 1,
    receiptId,
    requestId,
    channel: 'ecpan',
    botId: value.botId,
    targetId: value.targetId,
    conversationId,
    outcome: value.outcome,
    messageId,
    providerMessageIds,
    startedAt: timestampOf(value.startedAt, 'receipt.startedAt'),
    completedAt: value.completedAt === null ? null : timestampOf(value.completedAt, 'receipt.completedAt'),
    ...media ? { text, attachments } : {},
    ...(value.pending === true ? { pending: true } : {}),
    ...(value.cleanupPending === true ? { cleanupPending: true } : {}),
  };
}

function parseReceiptRecord(value) {
  if (!isPlainObject(value) || !sameKeys(value, RECEIPT_RECORD_KEYS)
    || value.version !== ECPAN_MESSAGING_RECORD_VERSION) {
    throw unsupported('operation');
  }
  if (value.state !== 'pending' && value.state !== 'settled') throw unsupported('operation');
  if (typeof value.fingerprint !== 'string' || !/^[a-f0-9]{64}$/u.test(value.fingerprint)) throw unsupported('operation');
  if (typeof value.botId !== 'string' || !BOT_ID_PATTERN.test(value.botId)) throw unsupported('operation');
  if (typeof value.targetId !== 'string' || !USER_CHAT_ID_PATTERN.test(value.targetId)) throw unsupported('operation');
  const receipt = parseReceiptValue(value.receipt);
  if (receipt.botId !== value.botId || receipt.targetId !== value.targetId) throw unsupported('operation');
  let failure = null;
  if (value.failure !== null) {
    if (!isPlainObject(value.failure) || !sameKeys(value.failure, ['code', 'partial'])) throw unsupported('operation');
    if (typeof value.failure.code !== 'string' || !value.failure.code
      || typeof value.failure.partial !== 'boolean') throw unsupported('operation');
    failure = { code: value.failure.code, partial: value.failure.partial };
  }
  return {
    version: ECPAN_MESSAGING_RECORD_VERSION,
    operationId: identifierOf(value.operationId, 'operation.operationId', 128),
    fingerprint: value.fingerprint,
    botId: value.botId,
    targetId: value.targetId,
    conversationId: identifierOf(value.conversationId, 'operation.conversationId', 512),
    state: value.state,
    startedAt: timestampOf(value.startedAt, 'operation.startedAt'),
    receipt,
    failure,
  };
}

function recordSchema(parse) {
  return Object.freeze({
    parse,
    safeParse(value) {
      try {
        return { success: true, data: parse(value) };
      } catch (error) {
        return { success: false, error };
      }
    },
  });
}

/**
 * Version 1 is the initial schema, so no compatible older version is admitted.
 * A future incompatible change must bump the domain version; compatible record
 * additions can use compatibleVersions plus a parser that accepts both shapes.
 */
export const ECPAN_MESSAGING_DOMAIN = Object.freeze({
  name: ECPAN_MESSAGING_DOMAIN_NAME,
  version: 1,
  layout: 'per-record',
  tables: Object.freeze({
    targets: Object.freeze({ valueSchema: recordSchema(parseTargetRecord) }),
    receipts: Object.freeze({ valueSchema: recordSchema(parseReceiptRecord) }),
  }),
});

/** Ledger key of one (bot, target) pair; the table makes ids ambiguous without it. */
export function ecpanMessagingTargetKey(botId, targetId) {
  return createHash('sha256').update(`${botId}\u0000${targetId}`).digest('hex');
}

/** Idempotency key of one operation. The raw id stays inside the record. */
export function ecpanMessagingOperationKey(operationId) {
  return createHash('sha256').update(operationId).digest('hex');
}

/** Public projection of one ledger record; `channel` lets rdmgmt filter by platform. */
export function publicTarget(record) {
  return {
    botId: record.botId,
    channel: 'ecpan',
    targetId: record.targetId,
    kind: record.kind,
    name: record.name,
    route: { chatId: record.route.chatId },
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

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
      entry.opening ??= storageDomain.open(ECPAN_MESSAGING_DOMAIN);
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

class EcpanMessagingStore {
  #entry;
  #domain;
  #closing = null;

  constructor(entry, domain) {
    this.#entry = entry;
    this.#domain = domain;
  }

  #assertOpen() {
    if (this.#closing) {
      throw storeError('ecpan-messaging-store-closed', 'Ecpan messaging store is closed.');
    }
  }

  #targets() {
    return this.#domain.table('targets');
  }

  #receipts() {
    return this.#domain.table('receipts');
  }

  /** Every target of one bot, ordered by target id so callers see a stable list. */
  listTargets(botId) {
    this.#assertOpen();
    const rows = [];
    for (const [, record] of this.#targets().entries()) {
      if (record.botId !== botId) continue;
      rows.push(publicTarget(record));
    }
    rows.sort((left, right) => (left.targetId < right.targetId ? -1 : left.targetId > right.targetId ? 1 : 0));
    return rows;
  }

  /** One target of one bot, or `null` when this bot does not own the chat. */
  readTarget(botId, targetId) {
    this.#assertOpen();
    const record = this.#targets().get(ecpanMessagingTargetKey(botId, targetId));
    return record ? publicTarget(record) : null;
  }

  /**
   * Store one target. The caller has already decided between an equal re-issue
   * (idempotent) and a conflict; this only refuses to lose a concurrent write.
   */
  writeTarget(record) {
    this.#assertOpen();
    return this.#targets().put(ecpanMessagingTargetKey(record.botId, record.targetId), {
      version: ECPAN_MESSAGING_RECORD_VERSION,
      ...record,
    });
  }

  /** One operation record (pending or settled), or `null` when unknown. */
  readReceipt(operationId) {
    this.#assertOpen();
    return this.#receipts().get(ecpanMessagingOperationKey(operationId)) ?? null;
  }

  /**
   * Find an operation record by its receipt id.
   *
   * `getReceipt()` accepts either identifier a caller may hold: the operation id
   * it supplied, or the receipt id the service returned. The fallback is a scan
   * because the table is keyed by the operation id and the volume is one row per
   * send attempt.
   */
  readReceiptByReceiptId(receiptId) {
    this.#assertOpen();
    for (const [, record] of this.#receipts().entries()) {
      if (record.receipt?.receiptId === receiptId) return record;
    }
    return null;
  }

  writeReceipt(record) {
    this.#assertOpen();
    return this.#receipts().put(ecpanMessagingOperationKey(record.operationId), {
      version: ECPAN_MESSAGING_RECORD_VERSION,
      ...record,
    });
  }

  /**
   * Drop one operation record.
   *
   * Used when the platform was never touched: nothing was published, so the
   * operation id must stay usable instead of being burned by a permanent
   * failure. A dispatched operation is never deleted — its record is the only
   * proof the send happened.
   */
  deleteReceipt(operationId) {
    this.#assertOpen();
    return this.#receipts().delete(ecpanMessagingOperationKey(operationId));
  }

  close() {
    this.#closing ??= releaseDomain(this.#entry);
    return this.#closing;
  }
}

/** Open the `ecpan_messaging` unit over the official DSH storageDomain facility. */
export async function openEcpanMessagingStore(storageDomain) {
  if (!storageDomain || typeof storageDomain.open !== 'function') {
    throw new TypeError('Ecpan messaging storage requires ctx.storageDomain.');
  }
  const { entry, domain } = await acquireDomain(storageDomain);
  return new EcpanMessagingStore(entry, domain);
}

export { parseTargetRecord, parseReceiptRecord };
