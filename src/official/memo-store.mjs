import { createHash } from 'node:crypto';

/**
 * Durable memo outbox of the Ecpan connector (`ecpan_memo`).
 *
 * This is the sidecar half of `dshIm.memo.v1`: every inbound human message the
 * official Satori pipeline sees is captured here, and `memo.list` / `memo.ack`
 * serve it to rdmgmt. Three tables carry the legacy three-table semantics, plus
 * one ledger for the cursor:
 *
 *   memo  — the outbox itself. `seq` is the consumer cursor and is assigned from
 *           one monotonic counter, never from the official `im_messages.seq`
 *           (that one mixes outbound messages and is evicted by `maxRecords`).
 *   ack   — one independent cursor per (bot, consumer).
 *   fence — the delete fence. A purged source message is remembered here so a
 *           late capture (a redelivery, a historical replay) can never put it
 *           back.
 *   meta  — the counter's table home, used when the backend exposes no usable
 *           domain `global` document (and always written next to it otherwise).
 *
 * Three implementation differences from the SQLite predecessor, each forced by
 * the storage-domain contract (`docs/CONTRACT.md`): records are keyed by a
 * hashed identity because a per-record key is a path segment; there is no
 * cross-table transaction, so the fence check and the insert share one
 * serialized critical section instead (`#serial`); and the monotonic `seq`
 * lives in the domain's global document, which is what survives a purge of the
 * newest row (the SQLite `sqlite_sequence` was left untouched for the same
 * reason).
 */

export const ECPAN_MEMO_DOMAIN_NAME = 'ecpan_memo';
export const ECPAN_MEMO_RECORD_VERSION = 1;
export const ECPAN_MEMO_DEFAULT_CONSUMER = 'rdmgmt';
export const ECPAN_MEMO_DEFAULT_LIMIT = 100;
export const ECPAN_MEMO_MAX_LIMIT = 500;
const MAX_FENCE_KEYS = 500;

const MENTION_KINDS = new Set(['direct', 'user', 'name', 'all', 'none']);
const QUOTE_STATUSES = new Set(['self', 'other', 'unknown', 'none']);

function invalid(message) {
  return Object.assign(new TypeError(message), { code: 'ecpan-memo-invalid' });
}

function storeError(code, message) {
  return Object.assign(new Error(message), { code });
}

function unsupported(kind) {
  return new TypeError(`Unsupported Ecpan memo ${kind} record.`);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function identifier(value, label, max = 256) {
  if (typeof value !== 'string' || !value.trim() || value.length > max
    || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(value)) {
    throw invalid(`Ecpan memo ${label} is invalid`);
  }
  return value.trim();
}

/**
 * The bot identity of one memo row.
 *
 * It is the connector's bot record id (what `listBots()` hands to rdmgmt), not
 * the Satori id, which is why the sidecar resolves it before recording.
 */
export function ecpanMemoBotId(value) {
  return identifier(value, 'botId', 128);
}

function optionalText(value, max = 2048) {
  if (value == null) return null;
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return null;
  const result = String(value).trim();
  return result ? result.slice(0, max) : null;
}

function optionalNumber(value, { positive = false } = {}) {
  if (!Number.isSafeInteger(value)) return null;
  if (positive ? value <= 0 : value < 0) return null;
  return value;
}

function optionalSentAt(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function attachmentView(kind, value) {
  if (!isPlainObject(value)) return null;
  const result = { kind };
  const name = optionalText(value.name ?? value.fileName);
  const mediaType = optionalText(value.mediaType, 256);
  const size = optionalNumber(value.size);
  const width = optionalNumber(value.width, { positive: true });
  const height = optionalNumber(value.height, { positive: true });
  const unavailableReason = optionalText(value.unavailableReason, 512);
  if (name) result.name = name;
  if (mediaType) result.mediaType = mediaType;
  if (size !== null) result.size = size;
  if (width !== null) result.width = width;
  if (height !== null) result.height = height;
  if (unavailableReason) result.unavailableReason = unavailableReason;
  return result;
}

/** Identity of one captured message across every consumer and every restart. */
export function ecpanMemoSourceKey({ botId: bot, chatId, messageId } = {}) {
  return `${ecpanMemoBotId(bot)}:${identifier(chatId, 'chatId')}:${identifier(messageId, 'messageId')}`;
}

function memoMetadata(payload = {}) {
  const memoVersion = payload.memoVersion === 2 ? 2 : 1;
  const quoteTargetId = optionalText(payload.quoteTargetId);
  const quoteSenderUserId = optionalText(payload.quoteSenderUserId);
  // Version 1 did not persist reply evidence. Keep missing evidence unknown
  // rather than inventing quoteStatus=none or quoteStatus=self.
  const quoteStatus = QUOTE_STATUSES.has(payload.quoteStatus)
    ? payload.quoteStatus
    : ((memoVersion === 1 || quoteTargetId || quoteSenderUserId) ? 'unknown' : 'none');
  const memoEligible = memoVersion === 1
    ? false
    : typeof payload.memoEligible === 'boolean'
      ? payload.memoEligible
      : payload.kind === 'direct'
        || ['direct', 'user', 'name', 'all'].includes(payload.mentionKind)
        || quoteStatus === 'self'
        || quoteStatus === 'unknown';
  return { memoVersion, memoEligible, quoteStatus, quoteTargetId, quoteSenderUserId };
}

/**
 * Build the stored record of one normalized Ecpan message.
 *
 * The input is the provider boundary message (`session.raw`), whose field names
 * are the legacy ones, so this port stays byte-compatible with the payload the
 * SQLite store wrote. The output deliberately contains no media bytes and no
 * lazy loader: attachments are metadata only.
 */
export function ecpanMemoRecord(message, { botId } = {}) {
  if (!isPlainObject(message)) throw invalid('Ecpan memo message is required');
  const owner = ecpanMemoBotId(botId);
  const chatId = identifier(message.conversationId, 'chatId');
  const messageId = identifier(message.messageId, 'messageId');
  const senderId = identifier(message.senderId, 'senderId');
  const kind = message.kind === 'group' || message.kind === 'direct' ? message.kind : null;
  if (!kind) throw invalid('Ecpan memo kind is invalid');
  const mentionKind = MENTION_KINDS.has(message.mentionKind) ? message.mentionKind : null;
  if (!mentionKind) throw invalid('Ecpan memo mentionKind is invalid');
  const providerMessageType = Number.isSafeInteger(message.providerMessageType)
    ? message.providerMessageType
    : optionalText(message.providerMessageType, 64);
  const attachments = [
    ...(Array.isArray(message.images) ? message.images.map((item) => attachmentView('image', item)) : []),
    ...(Array.isArray(message.files) ? message.files.map((item) => attachmentView('file', item)) : []),
  ].filter(Boolean);
  return {
    ...memoMetadata({ ...message, memoVersion: 2 }),
    sourceMessageKey: `${owner}:${chatId}:${messageId}`,
    botId: owner,
    chatId,
    messageId,
    providerMessageId: optionalText(message.providerMessageId),
    providerSeqId: optionalText(message.providerSeqId),
    providerMessageType,
    kind,
    senderId,
    senderAlternateId: optionalText(message.senderAlternateId),
    senderName: optionalText(message.senderName, 512),
    chatName: optionalText(message.chatName, 512),
    groupId: kind === 'group' ? optionalText(message.groupId) ?? chatId : null,
    groupName: kind === 'group' ? optionalText(message.groupName, 512) : null,
    originalContent: typeof message.originalContent === 'string'
      ? message.originalContent
      : typeof message.content === 'string' ? message.content : '',
    content: typeof message.content === 'string' ? message.content : '',
    sentAt: optionalSentAt(message.sentAt),
    mentionKind,
    todoCandidate: mentionKind === 'direct' || mentionKind === 'user' || mentionKind === 'name',
    attachments,
  };
}

function digest(text) {
  return createHash('sha256').update(text).digest('hex');
}

/** Record key of one captured message; the raw identity stays inside the row. */
export function ecpanMemoKey(botId, chatId, messageId) {
  return digest(`${ecpanMemoBotId(botId)}\u0000${identifier(chatId, 'chatId')}\u0000${identifier(messageId, 'messageId')}`);
}

/** Record key of one consumer cursor. */
export function ecpanMemoAckKey(botId, consumer) {
  return digest(`${ecpanMemoBotId(botId)}\u0000${identifier(consumer, 'consumer', 128)}`);
}

/** Record key of one delete fence. */
export function ecpanMemoFenceKey(sourceMessageKey) {
  return digest(identifier(sourceMessageKey, 'sourceMessageKey', 2048));
}

function memoRowParse(value) {
  if (!isPlainObject(value) || value.version !== ECPAN_MEMO_RECORD_VERSION) throw unsupported('memo');
  if (!Number.isSafeInteger(value.seq) || value.seq < 1) throw unsupported('memo');
  const botId = identifier(value.botId, 'botId', 128);
  const chatId = identifier(value.chatId, 'chatId');
  const messageId = identifier(value.messageId, 'messageId');
  const sourceMessageKey = identifier(value.sourceMessageKey, 'sourceMessageKey', 2048);
  // The stored identity is rebuilt, not trusted: a row whose key disagrees with
  // its own columns could be fenced under one identity and read under another.
  if (sourceMessageKey !== `${botId}:${chatId}:${messageId}`) throw unsupported('memo');
  if (value.sentAt !== null && optionalSentAt(value.sentAt) === null) throw unsupported('memo');
  if (!isPlainObject(value.payload)) throw unsupported('memo');
  if (typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))) {
    throw unsupported('memo');
  }
  return {
    version: ECPAN_MEMO_RECORD_VERSION,
    seq: value.seq,
    botId,
    chatId,
    messageId,
    sourceMessageKey,
    sentAt: optionalSentAt(value.sentAt),
    createdAt: value.createdAt,
    payload: value.payload,
  };
}

function ackRowParse(value) {
  if (!isPlainObject(value) || value.version !== ECPAN_MEMO_RECORD_VERSION) throw unsupported('ack');
  if (!Number.isSafeInteger(value.lastSeq) || value.lastSeq < 0) throw unsupported('ack');
  return {
    version: ECPAN_MEMO_RECORD_VERSION,
    botId: identifier(value.botId, 'botId', 128),
    consumer: identifier(value.consumer, 'consumer', 128),
    lastSeq: value.lastSeq,
    updatedAt: typeof value.updatedAt === 'string' && Number.isFinite(Date.parse(value.updatedAt))
      ? value.updatedAt : new Date(0).toISOString(),
  };
}

function fenceRowParse(value) {
  if (!isPlainObject(value) || value.version !== ECPAN_MEMO_RECORD_VERSION) throw unsupported('fence');
  return {
    version: ECPAN_MEMO_RECORD_VERSION,
    botId: identifier(value.botId, 'botId', 128),
    sourceMessageKey: identifier(value.sourceMessageKey, 'sourceMessageKey', 2048),
    createdAt: typeof value.createdAt === 'string' && Number.isFinite(Date.parse(value.createdAt))
      ? value.createdAt : new Date(0).toISOString(),
  };
}

function counterParse(value) {
  if (!isPlainObject(value) || value.version !== ECPAN_MEMO_RECORD_VERSION) {
    throw unsupported('counter');
  }
  if (!Number.isSafeInteger(value.seq) || value.seq < 0) throw unsupported('counter');
  return { version: ECPAN_MEMO_RECORD_VERSION, seq: value.seq };
}

/** Fixed key of the `meta` row that mirrors the domain cursor document. */
const META_SEQ_KEY = 'seq';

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
 *
 * `layout: 'per-record'` is the only layout whose keys this store may use: one
 * record per message keeps a capture write proportional to one message instead
 * of rewriting the whole outbox.
 */
export const ECPAN_MEMO_DOMAIN = Object.freeze({
  name: ECPAN_MEMO_DOMAIN_NAME,
  version: 1,
  layout: 'per-record',
  global: Object.freeze({
    schema: recordSchema(counterParse),
    initial: Object.freeze({ version: ECPAN_MEMO_RECORD_VERSION, seq: 0 }),
  }),
  tables: Object.freeze({
    memo: Object.freeze({ valueSchema: recordSchema(memoRowParse) }),
    ack: Object.freeze({ valueSchema: recordSchema(ackRowParse) }),
    fence: Object.freeze({ valueSchema: recordSchema(fenceRowParse) }),
    // The counter's second home. A backend that cannot expose the domain's
    // `global` document still materializes tables, so the unit keeps working
    // there; see `#counterValue`.
    meta: Object.freeze({ valueSchema: recordSchema(counterParse) }),
  }),
});

/** Flatten one stored row into the item shape the DTO projection consumes. */
function memoItemOf(row) {
  const payload = row.payload;
  return {
    ...payload,
    ...memoMetadata(payload),
    seq: Number(row.seq),
    sourceMessageKey: row.sourceMessageKey,
    // The row is authoritative: legacy payloads did not carry capture time.
    capturedAt: row.createdAt,
  };
}

// The facility permits one open handle per domain name. Proxy objects have no
// stable identity, so the fixed name owns one process-wide entry and reloads
// share it instead of failing with `already-open`.
let domainEntry = null;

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
      entry.opening ??= storageDomain.open(ECPAN_MEMO_DOMAIN);
      return { entry, domain: await entry.opening };
    } catch (error) {
      try { await releaseDomain(entry); } catch { /* preserve the open failure */ }
      throw error;
    }
  }
}

class EcpanMemoStore {
  #entry;
  #domain;
  #now;
  #globalUsable;
  #chain = Promise.resolve();
  #closing = null;

  constructor(entry, domain, now, globalUsable) {
    this.#entry = entry;
    this.#domain = domain;
    this.#now = now;
    this.#globalUsable = globalUsable;
  }

  /**
   * Where the monotonic cursor is written: the domain's global document when the
   * backend exposes a usable one, otherwise the `meta` table.
   */
  get counterSource() { return this.#globalUsable ? 'global' : 'meta'; }

  #assertOpen() {
    if (this.#closing) throw storeError('ecpan-memo-store-closed', 'Ecpan memo store is closed.');
  }

  #memos() { return this.#domain.table('memo'); }

  #acks() { return this.#domain.table('ack'); }

  #fences() { return this.#domain.table('fence'); }

  #meta() { return this.#domain.table('meta'); }

  #readMetaSeq() {
    const row = this.#meta().get(META_SEQ_KEY);
    return row ? counterParse(row).seq : 0;
  }

  #readGlobalSeq() {
    if (!this.#globalUsable) return 0;
    try {
      return counterParse(this.#domain.global.get()).seq;
    } catch {
      // A global document that stopped being readable must not block the ledger.
      return 0;
    }
  }

  /**
   * Highest cursor ever written, from both homes.
   *
   * Taking the maximum is what makes a backend switch — a facility upgrade that
   * gains `global`, or one that loses it — unable to rewind the cursor and
   * silently hide messages a consumer already acknowledged.
   */
  #counterValue() {
    return Math.max(this.#readMetaSeq(), this.#readGlobalSeq());
  }

  /**
   * Run one write as the single writer of this store.
   *
   * The medium has no cross-table transaction, so this chain is what makes the
   * fence check plus insert (and the counter bump plus insert) indivisible for
   * every in-process caller. It is the storage-domain equivalent of the
   * `BEGIN IMMEDIATE` the SQLite predecessor used.
   */
  async #serial(task) {
    const previous = this.#chain;
    let release;
    this.#chain = new Promise((resolve) => { release = resolve; });
    try {
      await previous;
      return await task();
    } finally {
      release();
    }
  }

  /**
   * Assign and durably reserve the next cursor value (gap, never duplicate).
   *
   * `meta` is written unconditionally and first: it is the ledger that survives
   * a backend which never exposes the global document, and the value already
   * reserved is never handed out twice even if the process dies right after.
   */
  async #nextSeq() {
    const next = this.#counterValue() + 1;
    const value = { version: ECPAN_MEMO_RECORD_VERSION, seq: next };
    await this.#meta().put(META_SEQ_KEY, value);
    if (this.#globalUsable) {
      try {
        await this.#domain.global.set(value);
      } catch {
        // Keep capturing on the table ledger; the next open re-probes `global`.
        this.#globalUsable = false;
      }
    }
    return next;
  }

  /**
   * Capture one normalized Ecpan message.
   *
   * Idempotent per `(botId, chatId, messageId)`: a redelivery returns the stored
   * row and keeps its original `seq`, so a consumer that already acknowledged
   * that position never sees it move. A fenced identity is refused outright,
   * which is what makes a purge final.
   */
  async record(message, { botId } = {}) {
    this.#assertOpen();
    const item = ecpanMemoRecord(message, { botId });
    return this.#serial(async () => {
      if (this.#fences().get(ecpanMemoFenceKey(item.sourceMessageKey))) return null;
      const key = ecpanMemoKey(item.botId, item.chatId, item.messageId);
      const existing = this.#memos().get(key);
      if (existing) return memoItemOf(existing);
      const row = {
        version: ECPAN_MEMO_RECORD_VERSION,
        seq: await this.#nextSeq(),
        botId: item.botId,
        chatId: item.chatId,
        messageId: item.messageId,
        sourceMessageKey: item.sourceMessageKey,
        sentAt: item.sentAt,
        createdAt: this.#now(),
        payload: item,
      };
      await this.#memos().put(key, row);
      return memoItemOf(row);
    });
  }

  /** One page of the outbox for a consumer, in ascending `seq` order. */
  async readPage({ botId, consumer = ECPAN_MEMO_DEFAULT_CONSUMER, afterSeq, limit = ECPAN_MEMO_DEFAULT_LIMIT } = {}) {
    this.#assertOpen();
    const bot = ecpanMemoBotId(botId);
    const owner = identifier(consumer, 'consumer', 128);
    if (afterSeq !== undefined && (!Number.isSafeInteger(afterSeq) || afterSeq < 0)) {
      throw invalid('Ecpan memo afterSeq is invalid');
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > ECPAN_MEMO_MAX_LIMIT) {
      throw invalid(`Ecpan memo limit must be between 1 and ${ECPAN_MEMO_MAX_LIMIT}`);
    }
    const acknowledged = this.#acks().get(ecpanMemoAckKey(bot, owner));
    if (afterSeq === undefined && !acknowledged) {
      // Never fall back to the newest seq: a new consumer, a restored backup or a
      // re-keyed bot would then skip the entire history without an error.
      throw storeError('ecpan-memo-cursor-required',
        'An Ecpan memo page requires an explicit afterSeq while the consumer has never acknowledged one.');
    }
    const cursor = afterSeq ?? Number(acknowledged.lastSeq);
    const fenced = new Set([...this.#fences().entries()].map(([, row]) => row.sourceMessageKey));
    const rows = [...this.#memos().entries()]
      .map(([, row]) => row)
      .filter((row) => row.botId === bot && row.seq > cursor && !fenced.has(row.sourceMessageKey))
      .sort((left, right) => left.seq - right.seq);
    const items = rows.slice(0, limit).map(memoItemOf);
    return {
      items,
      nextSeq: items.length ? items[items.length - 1].seq : cursor,
      hasMore: rows.length > items.length,
    };
  }

  /** Advance one consumer cursor; it never moves backwards. */
  async ack({ botId, consumer = ECPAN_MEMO_DEFAULT_CONSUMER, seq } = {}) {
    this.#assertOpen();
    const bot = ecpanMemoBotId(botId);
    const owner = identifier(consumer, 'consumer', 128);
    if (!Number.isSafeInteger(seq) || seq < 0) throw invalid('Ecpan memo ack seq is invalid');
    return this.#serial(async () => {
      // The counter is the highest seq ever assigned, so an acknowledgement stays
      // valid after a purge removed the row it pointed at.
      const newest = this.#counterValue();
      if (newest < seq) throw invalid('Ecpan memo ack cannot exceed the newest stored seq');
      const key = ecpanMemoAckKey(bot, owner);
      const existing = this.#acks().get(key);
      const lastSeq = Math.max(existing ? Number(existing.lastSeq) : 0, seq);
      await this.#acks().put(key, {
        version: ECPAN_MEMO_RECORD_VERSION,
        botId: bot,
        consumer: owner,
        lastSeq,
        updatedAt: this.#now(),
      });
      return { botId: bot, consumer: owner, seq: lastSeq };
    });
  }

  /** Rows of the outbox, or of one bot, for diagnostics (`status`). */
  count({ botId } = {}) {
    this.#assertOpen();
    const bot = botId === undefined ? null : ecpanMemoBotId(botId);
    let total = 0;
    for (const [, row] of this.#memos().entries()) {
      if (bot === null || row.botId === bot) total += 1;
    }
    return total;
  }

  /**
   * Fence then delete source messages of one bot.
   *
   * The fence is written first on purpose: a crash between the two writes leaves
   * a record that reads as already deleted instead of a resurrectable row, and
   * `readPage` drops fenced identities for exactly that window.
   */
  async fence({ botId, sourceMessageKeys } = {}) {
    this.#assertOpen();
    const bot = ecpanMemoBotId(botId);
    if (!Array.isArray(sourceMessageKeys)
      || sourceMessageKeys.length < 1 || sourceMessageKeys.length > MAX_FENCE_KEYS) {
      throw invalid(`Ecpan memo sourceMessageKeys must contain between 1 and ${MAX_FENCE_KEYS} keys`);
    }
    const prefix = `${bot}:`;
    const keys = [...new Set(sourceMessageKeys.map((value) => {
      const key = identifier(value, 'sourceMessageKey', 2048);
      if (!key.startsWith(prefix) || key.length === prefix.length) {
        throw invalid('Ecpan memo sourceMessageKey belongs to a different bot');
      }
      return key;
    }))].sort();
    const wanted = new Set(keys);
    return this.#serial(async () => {
      let fenced = 0;
      for (const key of keys) {
        const recordKey = ecpanMemoFenceKey(key);
        if (this.#fences().get(recordKey)) continue;
        await this.#fences().put(recordKey, {
          version: ECPAN_MEMO_RECORD_VERSION,
          botId: bot,
          sourceMessageKey: key,
          createdAt: this.#now(),
        });
        fenced += 1;
      }
      const doomed = [...this.#memos().entries()]
        .filter(([, row]) => row.botId === bot && wanted.has(row.sourceMessageKey))
        .map(([key]) => key);
      const deleted = doomed.length ? await this.#memos().deleteMany(doomed) : 0;
      return { botId: bot, fenced, deleted };
    });
  }

  close() {
    this.#closing ??= (async () => {
      try { await this.#chain; } catch { /* the chain never rejects a caller */ }
      await releaseDomain(this.#entry);
    })();
    return this.#closing;
  }

  /**
   * Converge both cursor homes on the current value, so an unused unit is still
   * a materialized unit.
   *
   * Two reasons: a read-only or misrouted medium fails *while loading* instead
   * of at the first captured message, and an operator can tell "no traffic yet"
   * apart from "the unit was never created" by looking at the store.
   *
   * It converges rather than seeds `0`: a unit written before the `meta` ledger
   * existed may already carry `global.seq = 5`, and seeding `0` next to it would
   * be exactly the rewind the two-home design exists to prevent.
   */
  async materialize() {
    this.#assertOpen();
    return this.#serial(async () => {
      const current = this.#counterValue();
      const value = { version: ECPAN_MEMO_RECORD_VERSION, seq: current };
      let ledgerMoved = false;
      if (this.#readMetaSeq() < current || !this.#meta().get(META_SEQ_KEY)) {
        await this.#meta().put(META_SEQ_KEY, value);
        ledgerMoved = true;
      }
      if (this.#globalUsable) {
        // Always written: a never-set document is reported as `initial`, so
        // skipping the equal-value case would leave an unused unit invisible.
        // A `setGlobal` that is present but unimplemented is a fallback, not an
        // open failure — that is the whole point of the second ledger.
        try {
          await this.#domain.global.set(value);
        } catch {
          this.#globalUsable = false;
        }
      }
      return ledgerMoved;
    });
  }
}

/**
 * Open the `ecpan_memo` unit over the official DSH storageDomain facility.
 *
 * The cursor prefers the domain's `global` document and falls back to the `meta`
 * table, so a backend that never exposes `setGlobal` still keeps a monotonic
 * sequence. Only a unit with no cursor home at all is refused, and that refusal
 * is what the sidecar reports through `status()`.
 */
export async function openEcpanMemoStore(storageDomain, { now = () => new Date().toISOString() } = {}) {
  if (!storageDomain || typeof storageDomain.open !== 'function') {
    throw new TypeError('Ecpan memo storage requires ctx.storageDomain.');
  }
  if (typeof now !== 'function') throw new TypeError('Ecpan memo storage requires a clock.');
  const { entry, domain } = await acquireDomain(storageDomain);
  try {
    if (!domain || typeof domain.table !== 'function') {
      throw storeError('ecpan-memo-store-unavailable',
        'The Ecpan memo unit is not a readable storage domain.');
    }
    // Without the `meta` table there is nowhere to keep the sequence that a purge
    // cannot rewind, so this shape is refused while loading.
    let meta;
    try {
      meta = domain.table('meta');
    } catch {
      meta = null;
    }
    if (!meta || typeof meta.put !== 'function') {
      throw storeError('ecpan-memo-store-unavailable',
        'The Ecpan memo unit has no meta table to hold its cursor.');
    }
    const store = new EcpanMemoStore(entry, domain, now, probeGlobal(domain));
    await store.materialize();
    return store;
  } catch (error) {
    try { await releaseDomain(entry); } catch { /* preserve the open failure */ }
    throw error;
  }
}

/** Whether the domain's global cursor document is present, readable and writable. */
function probeGlobal(domain) {
  try {
    const global = domain.global;
    if (!global || typeof global.get !== 'function' || typeof global.set !== 'function') return false;
    counterParse(global.get());
    return true;
  } catch {
    // A missing, broken or throwing handle is exactly what the `meta` ledger is
    // for; it must never fail the open.
    return false;
  }
}

export { memoItemOf };
