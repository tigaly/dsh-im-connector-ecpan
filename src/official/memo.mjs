/**
 * memo sidecar — the `satori/receive` capture half of `dshIm.memo.v1`.
 *
 * Why this hook instead of `im/message` (see the messaging audit §5.3): the
 * admission rules and the AI dispatch are *not* part of the memo premise. A
 * chat nobody admitted, and a group message that never mentioned the bot, are
 * still human content; `satori/receive` sees every frame before the intake
 * decides anything, and `bot.receive` awaits it before dispatching and before
 * acknowledging the platform event. The capture therefore does not depend on an
 * admission result, yet still completes before the ACK.
 *
 * Two hard requirements come with that hook:
 *
 * - **The listener never rejects.** `satori/receive` runs in Cordis `parallel`,
 *   whose aggregated rejection fails `bot.receive` and with it the platform ACK.
 *   Every failure path here ends in `logger.warn`.
 * - **One chat is written in order.** Parallel listeners are global, so a group
 *   that is busy can deliver frames out of order; a per-chat queue keeps the
 *   outbox order equal to the arrival order (the legacy per-chat history task
 *   was the same barrier).
 */

export const ECPAN_MEMO_DTO_VERSION = 1;

const ECPAN_PLATFORM_ID = 'ecpan';
const MENTION_KINDS = new Set(['direct', 'user', 'name', 'all', 'none']);
const QUOTE_STATUSES = new Set(['self', 'other', 'unknown', 'none']);

function invalidMemo(message) {
  return Object.assign(new TypeError(message), { code: 'ecpan-memo-invalid' });
}

/**
 * Normalize a thrown value to the `{ code, message }` pair `status()` reports.
 *
 * Diagnostics are the whole point of this type: a degraded memo unit must be
 * distinguishable from a quiet one without reading the Host log.
 */
function failureOf(error, fallbackCode = 'ecpan-memo-unavailable') {
  if (!error) return null;
  const code = typeof error.code === 'string' && error.code ? error.code : fallbackCode;
  const message = typeof error.message === 'string' && error.message ? error.message : String(error);
  return { code, message };
}

function memoUnavailable(message, failure) {
  const error = Object.assign(new Error(message), { code: 'ecpan-memo-unavailable' });
  if (failure) error.reason = { ...failure };
  return error;
}

function requiredMemoText(value, field) {
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) {
    throw invalidMemo(`Ecpan memo ${field} is required`);
  }
  const text = String(value).trim();
  if (!text) throw invalidMemo(`Ecpan memo ${field} is required`);
  return text;
}

function optionalMemoText(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return null;
  const text = String(value).trim();
  return text || null;
}

function memoIsoTimestamp(value, field) {
  let timestamp = value;
  if (typeof timestamp === 'string' && /^\d+(?:\.0+)?$/.test(timestamp.trim())) {
    timestamp = Number(timestamp.trim());
  }
  if (typeof timestamp === 'number' && !Number.isFinite(timestamp)) {
    throw invalidMemo(`Ecpan memo ${field} is invalid`);
  }
  if (timestamp === undefined || timestamp === null || timestamp === '') {
    throw invalidMemo(`Ecpan memo ${field} is required`);
  }
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) throw invalidMemo(`Ecpan memo ${field} is invalid`);
  return date.toISOString();
}

function memoSentAt(value, capturedAt) {
  try {
    return memoIsoTimestamp(value, 'sentAt');
  } catch (error) {
    if (error?.code === 'ecpan-memo-invalid') return capturedAt;
    throw error;
  }
}

function memoAttachment(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw invalidMemo('Ecpan memo attachment is invalid');
  }
  const kind = item.kind === 'image' || item.kind === 'file' ? item.kind : null;
  if (!kind) throw invalidMemo('Ecpan memo attachment kind is invalid');
  return {
    kind,
    name: optionalMemoText(item.name ?? item.fileName) ?? (kind === 'image' ? '未命名图片' : '未命名附件'),
    mediaType: optionalMemoText(item.mediaType),
    size: Number.isSafeInteger(item.size) && item.size >= 0 ? item.size : null,
    width: Number.isSafeInteger(item.width) && item.width > 0 ? item.width : null,
    height: Number.isSafeInteger(item.height) && item.height > 0 ? item.height : null,
    unavailableReason: optionalMemoText(item.unavailableReason),
  };
}

function memoOriginalText(originalContent, attachments) {
  if (originalContent.length > 0 || attachments.length === 0) return originalContent;
  if (attachments.length > 1) return '[附件]';
  return attachments[0].kind === 'image' ? '[图片]' : '[文件]';
}

/**
 * Public `dshIm.memo.v1` DTO. Never expose the store payload or lazy media fields.
 *
 * Field-for-field the same projection the legacy facade applied, so rdmgmt's
 * `normalizeMemoItem` cannot tell the two sources apart.
 */
export function publicMemoItem(item, { botId } = {}) {
  const seq = item?.seq;
  if (!Number.isSafeInteger(seq) || seq < 1) throw invalidMemo('Ecpan memo seq is invalid');
  const messageId = requiredMemoText(item.messageId, 'messageId');
  const chatId = requiredMemoText(item.chatId, 'chatId');
  const chatType = item.kind === 'group' || item.chatType === 'group' ? 'group'
    : item.kind === 'direct' || item.chatType === 'direct' ? 'direct' : null;
  if (!chatType) throw invalidMemo('Ecpan memo chatType is invalid');
  const mentionKind = MENTION_KINDS.has(item.mentionKind) ? item.mentionKind : null;
  if (!mentionKind) throw invalidMemo('Ecpan memo mentionKind is invalid');
  const addressed = chatType === 'direct' || ['direct', 'user', 'name'].includes(mentionKind);
  const originalContent = typeof item.originalContent === 'string'
    ? item.originalContent : item.originalText;
  if (typeof originalContent !== 'string') throw invalidMemo('Ecpan memo originalText is required');
  const attachments = (Array.isArray(item.attachments) ? item.attachments : []).map(memoAttachment);
  const capturedAt = memoIsoTimestamp(item.capturedAt, 'capturedAt');
  return {
    seq,
    sourceMessageKey: requiredMemoText(item.sourceMessageKey, 'sourceMessageKey'),
    botId: requiredMemoText(item.botId ?? botId, 'botId'),
    channel: 'ecpan',
    messageId,
    providerSeqId: optionalMemoText(item.providerSeqId),
    providerMessageType: optionalMemoText(item.providerMessageType),
    chatId,
    chatType,
    groupId: chatType === 'group' ? optionalMemoText(item.groupId) ?? chatId : null,
    groupName: chatType === 'group' ? optionalMemoText(item.groupName ?? item.chatName) : null,
    senderId: optionalMemoText(item.senderId),
    senderName: optionalMemoText(item.senderName),
    originalText: memoOriginalText(originalContent, attachments),
    sentAt: memoSentAt(item.sentAt, capturedAt),
    capturedAt,
    addressed,
    mentionKind,
    todoCandidate: addressed && (chatType === 'direct' || mentionKind !== 'all'),
    memoVersion: item.memoVersion === 2 ? 2 : 1,
    memoEligible: item.memoEligible === true,
    quoteStatus: QUOTE_STATUSES.has(item.quoteStatus) ? item.quoteStatus : 'unknown',
    quoteTargetId: typeof item.quoteTargetId === 'string' ? item.quoteTargetId : null,
    quoteSenderUserId: typeof item.quoteSenderUserId === 'string' ? item.quoteSenderUserId : null,
    attachments,
  };
}

class EcpanMemoSidecar {
  #store;
  #logger;
  #now;
  #platformId;
  #resolveBotId;
  #chains = new Map();
  #captured = 0;
  #failure = null;
  #closed = false;

  constructor({ store, logger, now, platformId, resolveBotId, failure }) {
    this.#store = store;
    this.#logger = logger;
    this.#now = now;
    this.#platformId = platformId;
    this.#resolveBotId = resolveBotId;
    // A unit that failed to open is reported, not hidden: capture stays a no-op
    // and `status()` carries the reason the caller could not see otherwise.
    this.#failure = failureOf(failure);
  }

  get version() { return ECPAN_MEMO_DTO_VERSION; }

  #iso() {
    return new Date(this.#now()).toISOString();
  }

  #warn(message, error) {
    try {
      this.#logger?.warn?.(message, error);
    } catch { /* logging must never fail the inbound listener */ }
  }

  #fail(code, error) {
    const failure = failureOf(error, code);
    if (failure) this.#failure = failure;
    return failure;
  }

  #requireStore() {
    if (this.#closed) throw memoUnavailable('The Ecpan memo sidecar is closed.', this.#failure);
    if (!this.#store) {
      throw memoUnavailable(
        `The Ecpan memo unit is not available${this.#failure ? `: ${this.#failure.message}` : ''}`,
        this.#failure,
      );
    }
    return this.#store;
  }

  /**
   * Register the capture listener; the returned disposer is the effect cleanup.
   *
   * The listener returns the capture promise on purpose: `parallel` awaits it, so
   * the event is durable before the platform ACK, and it resolves even on
   * failure because `handle` swallows everything.
   */
  attach(ctx) {
    if (!ctx || typeof ctx.on !== 'function') {
      throw new TypeError('The Ecpan memo sidecar needs a Cordis context to listen on satori/receive.');
    }
    return ctx.on('satori/receive', (session) => this.handle(session));
  }

  /**
   * Capture one received frame. Resolves on every path; never rejects.
   *
   * The per-chat queue is awaited rather than detached: a rejected or detached
   * write would lose the durability the hook is chosen for.
   */
  async handle(session) {
    if (this.#closed || !this.#store) return;
    let message;
    let botId;
    try {
      message = this.#capturable(session);
      if (!message) return;
      botId = this.#botIdOf(session.bot?.id);
      if (!botId) {
        this.#warn(`[ecpan-memo] no connector bot owns Satori bot "${String(session.bot?.id)}"; the message was not captured`);
        return;
      }
    } catch (error) {
      this.#fail('ecpan-memo-capture-failed', error);
      this.#warn('[ecpan-memo] receive inspection failed', error);
      return;
    }
    const chatKey = `${botId}\u0000${message.conversationId}`;
    await this.#enqueue(chatKey, () => this.#store.record(message, { botId }));
  }

  /**
   * The raw Ecpan message of one frame, or `null` when it is not memo material.
   *
   * Only frames of this connector's platform are considered, and the two legacy
   * exclusions apply: the bot's own output and its progress notices are never
   * human content. Ordinary group traffic *is* captured — the DTO says
   * `memoEligible: false` for it, which is exactly how the legacy store behaved
   * for admitted messages and stronger for unadmitted chats.
   */
  #capturable(session) {
    if (!session || typeof session !== 'object') return null;
    if (session.type !== 'message') return null;
    const bot = session.bot;
    if (!bot || typeof bot !== 'object' || bot.platform !== this.#platformId) return null;
    // A live Cordis `Session` exposes the provider event it was built from
    // (`event.raw`), not `raw`; tests and other embedders hand over a plain
    // object. Reading only `session.raw` made every real frame look empty, so
    // capture silently dropped traffic that had already been delivered.
    const raw = session.event?.raw ?? session.raw;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (raw.progressNotice === true) return null;
    if (raw.senderIsBot === true) return null;
    if (session.message?.sender?.isBot === true) return null;
    if (typeof raw.conversationId !== 'string' || !raw.conversationId.trim()) return null;
    return raw;
  }

  /**
   * Translate the Satori bot id into the connector's bot record id.
   *
   * rdmgmt lists bots through `listBots()` (record ids such as `bot-08e1…`), so a
   * memo stored under the Satori id `ecpan:local-…` would be invisible to it. An
   * unresolvable id is skipped loudly rather than mis-attributed silently.
   */
  #botIdOf(satoriId) {
    if (this.#resolveBotId === null || typeof satoriId !== 'string' || !satoriId) return null;
    let resolved;
    try {
      resolved = this.#resolveBotId(satoriId);
    } catch (error) {
      this.#warn('[ecpan-memo] bot id resolution failed', error);
      return null;
    }
    if (resolved === null || resolved === undefined) return null;
    const text = String(resolved).trim();
    return text || null;
  }

  /** Serialize captures of one chat, and keep every failure inside this call. */
  #enqueue(chatKey, task) {
    const tail = this.#chains.get(chatKey) ?? Promise.resolve();
    const run = tail.then(() => task(), () => task());
    const settled = run.then(
      () => { this.#captured += 1; },
      (error) => {
        this.#fail('ecpan-memo-capture-failed', error);
        this.#warn('[ecpan-memo] capture failed', error);
      },
    );
    this.#chains.set(chatKey, settled);
    settled.then(() => {
      if (this.#chains.get(chatKey) === settled) this.#chains.delete(chatKey);
    });
    return settled;
  }

  /** One page of `dshIm.memo.v1` items, projected from the stored records. */
  async list(input = {}) {
    const store = this.#requireStore();
    if (input !== null && typeof input !== 'object') {
      throw invalidMemo('Ecpan memo list takes an object with botId, consumer, afterSeq and limit');
    }
    const page = await store.readPage(input);
    return {
      items: page.items.map((item) => publicMemoItem(this.#withCaptureTime(item), { botId: item.botId })),
      nextSeq: page.nextSeq,
      hasMore: page.hasMore,
    };
  }

  /** Advance one consumer cursor (the upstream receipt of a committed page). */
  async ack(input = {}) {
    const store = this.#requireStore();
    if (input !== null && typeof input !== 'object') {
      throw invalidMemo('Ecpan memo ack takes an object with botId, consumer and seq');
    }
    return store.ack(input);
  }

  /**
   * Operational state of the sidecar, safe to call at any time.
   *
   * `capturedCount` counts completed capture calls of this instance (idempotent
   * redeliveries included), `storedCount` is the authoritative number of rows in
   * the unit, and `counter` says whether the sequence is written through the
   * domain `global` document or the `meta` ledger. A degraded unit reports
   * `available: false` plus the `lastError` that caused it instead of looking
   * like a quiet inbox.
   */
  async status() {
    const state = {
      version: ECPAN_MEMO_DTO_VERSION,
      available: Boolean(this.#store) && !this.#closed,
      counter: null,
      capturedCount: this.#captured,
      storedCount: null,
    };
    if (this.#store && !this.#closed) {
      state.counter = typeof this.#store.counterSource === 'string' ? this.#store.counterSource : null;
      try {
        state.storedCount = typeof this.#store.count === 'function' ? this.#store.count() : null;
      } catch (error) {
        this.#fail('ecpan-memo-store-unavailable', error);
        state.available = false;
      }
    }
    if (this.#failure) state.lastError = { ...this.#failure };
    return state;
  }

  /**
   * Supply a capture time for a row that predates the column.
   *
   * Rows written by this store always carry one; the fallback exists so a
   * restored legacy payload cannot make the whole page unusable.
   */
  #withCaptureTime(item) {
    if (typeof item.capturedAt === 'string' && item.capturedAt) return item;
    return { ...item, capturedAt: this.#iso() };
  }

  /** Release the queue and refuse new work; the store belongs to its opener. */
  async close() {
    this.#closed = true;
    const tails = [...this.#chains.values()];
    this.#chains.clear();
    await Promise.all(tails);
  }
}

/**
 * Build the memo sidecar.
 *
 * `store` is the opened `ecpan_memo` unit (or `null` when it could not be
 * opened, in which case `list`/`ack` fail with `ecpan-memo-unavailable` while
 * capture stays a no-op), `resolveBotId` maps a Satori bot id to the connector
 * bot record id, and `platformId` is the platform whose frames are captured.
 */
export function createEcpanMemoSidecar({
  store = null,
  logger = null,
  now = Date.now,
  platformId = ECPAN_PLATFORM_ID,
  resolveBotId = null,
  failure = null,
} = {}) {
  if (typeof now !== 'function') throw new TypeError('An Ecpan memo sidecar requires a clock.');
  if (typeof platformId !== 'string' || !platformId) {
    throw new TypeError('An Ecpan memo sidecar requires a platform id.');
  }
  if (resolveBotId !== null && typeof resolveBotId !== 'function') {
    throw new TypeError('An Ecpan memo sidecar resolveBotId must be a function or null.');
  }
  return new EcpanMemoSidecar({ store, logger, now, platformId, resolveBotId, failure });
}
