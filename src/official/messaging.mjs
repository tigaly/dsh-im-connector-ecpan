import { createHash, randomUUID } from 'node:crypto';
import { logDiagnostic } from './diagnostics.mjs';
import { ECPAN_MEMO_DTO_VERSION } from './memo.mjs';
import { openEcpanMessagingStore } from './messaging-store.mjs';

/**
 * `ctx.ecpanMessaging` — the replacement for the legacy `ctx.dshIm` facade.
 *
 * Design constraints this file encodes (see `docs/MIGRATION.md` §3 and the
 * messaging audit §5.2/§5.4):
 *
 * - **One CDP connection.** The provider instance always comes from the adapter
 *   that already connected it, through the per-plugin provider registry. This
 *   service never connects, and when no provider is published every method fails
 *   with `ecpan-messaging-unavailable` instead of opening a second client.
 * - **A local target ledger decides addressability.** `access.chats` means
 *   "may be admitted", not "may be messaged"; only a `targets` record makes a
 *   chat sendable, and only a recorded name lets the native first-contact path
 *   open a session.
 * - **`{sent:true}` stays the envelope.** rdmgmt tests `result.sent === true`
 *   and `receipt.outcome === 'sent'` in two different places, so the official
 *   `{status:'confirmed'}` shape must never leak outwards.
 * - **No silent double send.** A `pending` row is written before platform I/O
 *   and an operation id is bound to its exact request; a replay returns the
 *   stored receipt (or the stored failure) and never dispatches again.
 * - **`memo` keeps the legacy shape.** The outbox lives in the connector (`memo.mjs`
 *   captures from `satori/receive`, `memo-store.mjs` persists), and this service
 *   only re-exposes `{version, list, ack}` so rdmgmt can switch handles without
 *   touching its sync logic.
 */

export const ECPAN_MESSAGING_CONTRACT_VERSION = 1;
export const ECPAN_MESSAGING_RECEIPT_VERSION = 1;

const BOT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const USER_CHAT_ID_PATTERN = /^u[A-Za-z0-9._:@-]{1,127}$/u;
const OPERATION_ID_PATTERN = /^[A-Za-z0-9._:@-]{1,128}$/u;
const MAX_TEXT_CHARS = 64_000;
const MAX_ATTACHMENTS = 8;
const MAX_HISTORY_COUNT = 100;
const MAX_RECENT_TEXT = 4_000;
const MAX_PUBLIC_CONTACTS = 20;
const MAX_CANDIDATES = 5;

/**
 * Errors raised before the platform was touched, where the code itself tells the
 * caller what to fix. A definite platform rejection has no such detail, so it
 * collapses to `delivery-failed` (the facade's "the platform refused" outcome).
 */
const PRE_SEND_CODES = new Set([
  'ecpan-attachment-invalid', 'ecpan-attachment-name-invalid', 'ecpan-attachment-type-invalid',
  'ecpan-attachment-type-not-allowed', 'ecpan-attachment-type-mismatch',
  'ecpan-attachment-content-invalid', 'ecpan-attachment-content-mismatch',
  'ecpan-attachment-too-large', 'ecpan-attachment-count-exceeded', 'ecpan-attachment-total-too-large',
  'ecpan-first-session-text-required', 'ecpan-outbound-unavailable', 'ecpan-outbound-path-invalid',
  'ecpan-session-disabled', 'ecpan-session-not-found', 'capability-unavailable',
]);

/** The adapter closed its channel underneath us: the registry entry is stale, not absent. */
const PROVIDER_UNAVAILABLE_CODES = new Set(['bot-not-connected', 'ecpan-bridge-unavailable', 'ecpan-channel-closed']);

function messagingError(code, message, extras) {
  const error = new Error(message);
  error.code = code;
  if (extras) Object.assign(error, extras);
  return error;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function messageOf(error) {
  return typeof error?.message === 'string' ? error.message : String(error);
}

function codeOf(value) {
  return typeof value?.code === 'string' ? value.code : '';
}

function isAbort(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR'
    || error?.code === 'ABORTED' || error?.code === 'cancelled';
}

function cancellation(signal) {
  if (signal?.aborted) throw messagingError('cancelled', 'The Ecpan request was cancelled before dispatch.');
}

function botIdOf(value) {
  if (typeof value !== 'string' || !BOT_ID_PATTERN.test(value)) {
    throw messagingError('bad-request', 'An Ecpan bot id must match [A-Za-z0-9_-]{1,128}.');
  }
  return value;
}

function userChatIdOf(value) {
  // Group delivery is a separate transport this version does not implement; say
  // so instead of rejecting a group id as a malformed user target, so the caller
  // does not read it as a typo and retry with a repaired id.
  if (typeof value === 'string' && value.startsWith('g')) {
    throw messagingError('capability-unavailable',
      'Ecpan group delivery is not implemented; only personal direct chats are addressable.');
  }
  if (typeof value !== 'string' || !USER_CHAT_ID_PATTERN.test(value)) {
    throw messagingError('invalid-target', 'An Ecpan user target is a direct chat id starting with "u".');
  }
  return value;
}

function operationIdOf(value, field) {
  if (typeof value !== 'string' || !OPERATION_ID_PATTERN.test(value)) {
    throw messagingError('bad-request', `Ecpan ${field} must match [A-Za-z0-9._:@-]{1,128}.`);
  }
  return value;
}

function providerIdsOf(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((id) => typeof id === 'string' && id))].slice(0, 64);
}

function requestFingerprint(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** Only display metadata crosses the directory boundary; raw mobiles and ids stay inside. */
function publicContact(contact) {
  if (!isPlainObject(contact)) return null;
  const userId = typeof contact.userId === 'string' ? contact.userId.trim() : '';
  if (!userId) return null;
  const name = typeof contact.name === 'string' && contact.name.trim() ? contact.name.trim() : null;
  const label = typeof contact.label === 'string' && contact.label.trim()
    ? contact.label.trim() : (name ?? userId);
  return {
    userId,
    name,
    label,
    deptName: typeof contact.deptName === 'string' && contact.deptName.trim()
      ? contact.deptName.trim() : null,
  };
}

/**
 * One directory hit becomes a target only on an exact identity.
 *
 * A name must match the directory name exactly, and an id must be the directory
 * user id itself: this service never derives a chat id from a fuzzy hit, which is
 * what protects a mis-addressed daily report.
 */
function exactDirectoryContact(contact, name, personId) {
  if (!isPlainObject(contact)) return null;
  const userId = typeof contact.userId === 'string' ? contact.userId.trim() : '';
  if (!userId) return null;
  const targetId = `u${userId}`;
  if (!USER_CHAT_ID_PATTERN.test(targetId)) return null;
  const contactName = typeof contact.name === 'string' ? contact.name.trim() : '';
  if (name) {
    if (contactName !== name) return null;
  } else if (userId !== personId.replace(/^u/u, '')) {
    return null;
  }
  const label = typeof contact.label === 'string' && contact.label.trim()
    ? contact.label.trim() : (contactName || targetId);
  return { targetId, name: contactName || name || null, label };
}

/**
 * One staged attachment as this service will describe it in the receipt.
 *
 * The bytes are decoded here so the receipt can carry the same `size`/`sha256`
 * the caller computed from its draft; the provider stages the identical bytes,
 * so a mismatch with its own report means the send cannot be attributed.
 */
function describeAttachments(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0 || attachments.length > MAX_ATTACHMENTS) {
    throw messagingError('ecpan-attachment-count-exceeded',
      `An Ecpan attachment message carries between 1 and ${MAX_ATTACHMENTS} files.`);
  }
  return attachments.map((attachment, index) => {
    if (!isPlainObject(attachment)
      || Object.keys(attachment).some((key) => !['kind', 'fileName', 'mediaType', 'contentBase64'].includes(key))) {
      throw messagingError('bad-request', `Ecpan attachment ${index + 1} has an unexpected shape.`);
    }
    const { kind, fileName, mediaType, contentBase64 } = attachment;
    if (!['image', 'file'].includes(kind) || typeof fileName !== 'string' || !fileName
      || typeof mediaType !== 'string' || !mediaType
      || typeof contentBase64 !== 'string' || !contentBase64) {
      throw messagingError('bad-request', `Ecpan attachment ${index + 1} is incomplete.`);
    }
    const bytes = Buffer.from(contentBase64, 'base64');
    if (bytes.length < 1 || bytes.toString('base64') !== contentBase64) {
      throw messagingError('bad-request', `Ecpan attachment ${index + 1} is not canonical base64.`);
    }
    return {
      kind,
      fileName,
      mediaType,
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  });
}

/**
 * Provider receipts report ids for every part it confirmed; reuse them verbatim.
 * `partial` is the provider's fourth value and only rides a failure's receipt
 * (`docs/MIGRATION.md` §3), so it is preserved instead of collapsed.
 */
function receiptOutcomeOf(outcome) {
  if (outcome === 'sent' || outcome === 'failed' || outcome === 'partial') return outcome;
  return 'unknown';
}

function textBlockOf(source, providerMessageIds, textPresent) {
  if (!textPresent) return null;
  const block = isPlainObject(source?.text) ? source.text : null;
  const fromBlock = providerIdsOf(block?.providerMessageIds);
  const ids = fromBlock.length > 0 ? fromBlock : providerMessageIds;
  if (ids.length === 0) return null;
  const messageId = typeof block?.messageId === 'string' && block.messageId
    ? block.messageId : ids.at(-1);
  return { messageId, providerMessageIds: [...ids] };
}

/**
 * Pair every staged attachment with the provider's confirmation by position and
 * by content digest. Anything that does not line up stays unconfirmed.
 */
function attachmentEntriesOf(source, expected) {
  if (expected.length === 0) return { entries: [], confirmed: [] };
  const reported = Array.isArray(source?.attachments) ? source.attachments : [];
  const entries = [];
  const confirmed = [];
  for (const [index, want] of expected.entries()) {
    const got = isPlainObject(reported[index]) ? reported[index] : null;
    const matches = Boolean(got)
      && got.kind === want.kind
      && got.fileName === want.fileName
      && got.mediaType === want.mediaType
      && got.size === want.size
      && got.sha256 === want.sha256;
    const ids = matches ? providerIdsOf(got.providerMessageIds) : [];
    const messageId = matches && typeof got.messageId === 'string' && got.messageId
      ? got.messageId : (ids.at(-1) ?? null);
    // The provider already proved every attachment against the chat history when
    // it produced this receipt; that claim is the primary evidence, not ours.
    const providerVerified = matches && got.verifiedInHistory === true;
    entries.push({
      kind: want.kind,
      fileName: want.fileName,
      mediaType: want.mediaType,
      size: want.size,
      sha256: want.sha256,
      messageId,
      providerMessageIds: ids,
      verifiedInHistory: providerVerified,
    });
    // Identity and verification are separate axes: a digest mismatch means the
    // receipt describes different bytes, which is a misattribution; a missing
    // verification only means the claim must be completed from history.
    confirmed.push(matches && ids.length > 0);
  }
  return { entries, confirmed };
}

function isoTimestampOf(value, fallback) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : fallback;
}

/**
 * Project one normalized provider message onto the read-only history DTO.
 *
 * rdmgmt attributes feedback per person and refuses any message whose provider
 * `chatId` differs from the requested one, so the projection keeps the provider's
 * own chat id instead of re-deriving it from the target.
 */
function recentMessageOf(message, chatId) {
  if (!isPlainObject(message) || message.progressNotice === true) return null;
  if (message.conversationId !== chatId) return null;
  const text = typeof message.content === 'string' ? message.content
    : (typeof message.originalContent === 'string' ? message.originalContent : '');
  if (!text.trim()) return null;
  const messageId = [message.messageId, message.providerMessageId, message.providerSeqId]
    .find((id) => typeof id === 'string' && id);
  if (!messageId) return null;
  const sentAt = Number(message.sentAt);
  const senderId = typeof message.senderId === 'string' ? message.senderId : null;
  return {
    messageId,
    chatId,
    chatType: message.kind === 'group' ? 'group' : 'direct',
    senderId,
    senderName: typeof message.senderName === 'string' && message.senderName.trim()
      ? message.senderName.trim() : null,
    text: text.slice(0, MAX_RECENT_TEXT),
    at: Number.isSafeInteger(sentAt) && sentAt > 0 ? sentAt : null,
    direction: message.senderIsBot === true ? 'out' : 'in',
  };
}

class EcpanMessagingService {
  #registry;
  #imConnector;
  #storageDomain;
  #storeOverride;
  #logger;
  #now;
  #memo;
  #storePromise = null;
  #inflight = new Set();
  #chatTails = new Map();
  #closed = false;

  constructor({ registry, imConnector, storageDomain, store, memo, logger, now } = {}) {
    if (!registry || typeof registry.get !== 'function' || typeof registry.has !== 'function') {
      throw new TypeError('ecpanMessaging requires a provider registry.');
    }
    if (!imConnector || typeof imConnector.list !== 'function') {
      throw new TypeError('ecpanMessaging requires the imConnector service.');
    }
    if (!store && (!storageDomain || typeof storageDomain.open !== 'function')) {
      throw new TypeError('ecpanMessaging requires ctx.storageDomain or an opened messaging store.');
    }
    if (typeof now !== 'function') throw new TypeError('ecpanMessaging requires a clock.');
    if (memo !== undefined && memo !== null
      && (typeof memo.list !== 'function' || typeof memo.ack !== 'function')) {
      throw new TypeError('ecpanMessaging requires a memo sidecar with list and ack.');
    }
    this.#registry = registry;
    this.#imConnector = imConnector;
    this.#storageDomain = storageDomain;
    this.#storeOverride = store ?? null;
    this.#memo = memo ?? null;
    this.#logger = logger;
    this.#now = now;
  }

  get contractVersion() {
    return ECPAN_MESSAGING_CONTRACT_VERSION;
  }

  get receiptVersion() {
    return ECPAN_MESSAGING_RECEIPT_VERSION;
  }

  // ---------------------------------------------------------------- plumbing

  #iso() {
    return new Date(this.#now()).toISOString();
  }

  #warn(message, error) {
    try {
      this.#logger?.warn?.(message, error);
    } catch { /* logging must never fail a send */ }
  }

  #store() {
    if (this.#closed) {
      return Promise.reject(messagingError('ecpan-messaging-unavailable', 'The Ecpan messaging service is closed.'));
    }
    if (this.#storeOverride) return Promise.resolve(this.#storeOverride);
    this.#storePromise ??= openEcpanMessagingStore(this.#storageDomain).catch((error) => {
      this.#storePromise = null;
      throw error;
    });
    return this.#storePromise;
  }

  /** Release the unit this service opened; a pre-opened store belongs to its creator. */
  async close() {
    this.#closed = true;
    const opening = this.#storePromise;
    this.#storePromise = null;
    if (!opening) return;
    try {
      const store = await opening;
      await store.close();
    } catch (error) {
      this.#warn('[ecpan-messaging] storage close failed', error);
    }
  }

  /**
   * Resolve one stored ecpan bot.
   *
   * `botId` is the connector's local record id, and the registry is keyed by the
   * Satori bot id, so this is the only place the two identities meet.
   */
  #bot(botId) {
    const id = botIdOf(botId);
    const listed = this.#imConnector.list();
    const record = Array.isArray(listed)
      ? listed.find((candidate) => candidate?.platform === 'ecpan' && String(candidate.id) === id)
      : undefined;
    if (!record) throw messagingError('invalid-target', `Unknown Ecpan bot "${id}".`);
    return { botId: id, satoriId: String(record.satoriId), record };
  }

  /**
   * The live provider of one bot; never connects one.
   *
   * A published provider whose channel is not ready is treated exactly like a
   * missing one: the caller gets `ecpan-messaging-unavailable` before any
   * dispatch, instead of a platform-level "not connected" that rdmgmt would
   * record as a plain failure.
   */
  #provider(bot) {
    const provider = this.#registry.get(bot.satoriId);
    if (!provider) {
      logDiagnostic('messaging.provider.missing', {
        botId: bot.id,
        satoriId: bot.satoriId,
        providers: this.#registry.keys(),
      });
      throw messagingError('ecpan-messaging-unavailable',
        'The Ecpan adapter of this bot is not connected, so no provider is available.');
    }
    let status;
    try {
      status = typeof provider.status === 'function' ? provider.status() : undefined;
    } catch {
      status = undefined;
    }
    if (isPlainObject(status) && status.ready !== true) {
      throw messagingError('ecpan-messaging-unavailable',
        'The Ecpan provider of this bot is not ready; the message was not dispatched.');
    }
    return provider;
  }

  /**
   * Resolve a sendable target: it must be recorded for this exact bot, be a
   * personal direct chat, and carry the contact name the native first contact
   * needs. Nothing here trusts `access.chats`.
   */
  async #ownedTarget(bot, targetId) {
    const id = userChatIdOf(targetId);
    const store = await this.#store();
    const target = store.readTarget(bot.botId, id);
    if (!target) {
      throw messagingError('unknown-target',
        'The chat is not recorded as a target of this bot; create it before sending.');
    }
    if (target.kind !== 'user' || target.route.chatId !== id) {
      throw messagingError('invalid-target', 'An Ecpan target must route to its own direct chat.');
    }
    if (typeof target.name !== 'string' || !target.name.trim()) {
      throw messagingError('invalid-target',
        'A direct Ecpan send requires the contact name recorded on the target.');
    }
    return target;
  }

  /**
   * Serialize sends per chat.
   *
   * The provider already chains its own outbound calls per chat, but the
   * messaging layer must not depend on that for ordering, and the receipt must
   * describe the order the platform actually saw.
   */
  async #serialize(chatId, task) {
    const previous = this.#chatTails.get(chatId) ?? null;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    this.#chatTails.set(chatId, gate);
    try {
      if (previous) await previous;
      return await task();
    } finally {
      release();
      if (this.#chatTails.get(chatId) === gate) this.#chatTails.delete(chatId);
    }
  }

  // ------------------------------------------------------------------ bots

  /** Every stored ecpan bot, with the run-state kind the connector reports. */
  async listBots() {
    const listed = this.#imConnector.list();
    const bots = [];
    for (const record of Array.isArray(listed) ? listed : []) {
      if (record?.platform !== 'ecpan') continue;
      const botId = String(record.id);
      let state = 'unknown';
      try {
        state = String(this.#imConnector.state?.(record.id)?.kind ?? 'unknown');
      } catch {
        state = 'unknown';
      }
      bots.push({
        botId,
        channel: 'ecpan',
        satoriId: String(record.satoriId),
        state,
        providerAvailable: this.#registry.has(String(record.satoriId)),
      });
    }
    return bots;
  }

  // --------------------------------------------------------------- targets

  /** The ledger of one bot, as a plain array (the legacy facade unwrapped `targets`). */
  async listTargets(botId) {
    const id = botIdOf(botId);
    const store = await this.#store();
    return store.listTargets(id);
  }

  /**
   * Record one addressable personal target.
   *
   * An equal re-issue is idempotent (a concurrent resolver may have written the
   * same row); a different route or name for the same id is a conflict, never a
   * silent overwrite, because the frozen route is what an approved draft points at.
   */
  async createTarget(botId, target) {
    const bot = this.#bot(botId);
    if (!isPlainObject(target) || Object.keys(target).some((key) => !['targetId', 'name', 'kind', 'route'].includes(key))) {
      throw messagingError('bad-request', 'An Ecpan target has exactly targetId, name, kind and route.');
    }
    const targetId = userChatIdOf(target.targetId);
    if (target.kind !== 'user') {
      throw messagingError('invalid-target', 'An Ecpan delivery target is a personal direct chat only.');
    }
    if (!isPlainObject(target.route) || Object.keys(target.route).some((key) => key !== 'chatId')) {
      throw messagingError('bad-request', 'An Ecpan target route carries only a chatId.');
    }
    if (target.route.chatId !== targetId) {
      throw messagingError('invalid-target', 'An Ecpan user target routes to its own direct chat id.');
    }
    const name = typeof target.name === 'string' ? target.name.trim() : '';
    if (!name) {
      throw messagingError('invalid-target',
        'A new Ecpan target requires the contact name used to open the session.');
    }
    const store = await this.#store();
    const existing = store.readTarget(bot.botId, targetId);
    if (existing) {
      if (existing.kind === 'user' && existing.route.chatId === targetId && existing.name === name) {
        return existing;
      }
      throw messagingError('target-conflict',
        'This target id already exists for the bot with a different route or name.');
    }
    const at = this.#iso();
    const record = {
      botId: bot.botId,
      targetId,
      kind: 'user',
      name,
      route: { chatId: targetId },
      createdAt: at,
      updatedAt: at,
    };
    await store.writeTarget(record);
    return {
      botId: bot.botId,
      channel: 'ecpan',
      targetId,
      kind: 'user',
      name,
      route: { chatId: targetId },
      createdAt: at,
      updatedAt: at,
    };
  }

  /**
   * Resolve a colleague through the Ecpan directory without guessing an id.
   *
   * A single answer is only reported when every connected bot answered a complete
   * search: a truncated first page proves nothing about the second page, so it is
   * `unmatched`, and two bots that both know the id make it `ambiguous`.
   */
  async resolveTarget(input = {}) {
    if (input !== null && typeof input !== 'object') {
      throw messagingError('bad-request', 'resolveTarget takes an object with a name or a personId.');
    }
    const name = typeof input?.name === 'string' ? input.name.trim() : '';
    const personId = typeof input?.personId === 'string' ? input.personId.trim() : '';
    if (!name && !personId) {
      throw messagingError('bad-request', 'resolveTarget requires a non-empty name or personId.');
    }
    const query = name || personId;
    const listed = this.#imConnector.list();
    const bots = (Array.isArray(listed) ? listed : []).filter((record) => record?.platform === 'ecpan');
    const connected = bots.filter((record) => this.#registry.has(String(record.satoriId)));
    if (connected.length === 0) {
      return {
        status: 'unavailable',
        candidates: [],
        message: 'No connected Ecpan bot can read the directory.',
      };
    }
    const matches = [];
    const keys = new Set();
    let truncated = false;
    for (const record of connected) {
      const provider = this.#registry.get(String(record.satoriId));
      if (!provider || typeof provider.searchContacts !== 'function') continue;
      let result;
      try {
        result = await provider.searchContacts({ query, scope: 'users' });
      } catch (error) {
        if (codeOf(error) === 'capability-unavailable') continue;
        return {
          status: 'unavailable',
          candidates: [],
          message: `Ecpan directory search failed: ${messageOf(error)}`,
        };
      }
      if (!isPlainObject(result) || !Array.isArray(result.contacts)
        || typeof result.complete !== 'boolean' || typeof result.hasMore !== 'boolean') {
        return {
          status: 'unavailable',
          candidates: [],
          message: 'The Ecpan directory search returned an invalid result.',
        };
      }
      if (result.complete !== true || result.hasMore !== false) {
        truncated = true;
        continue;
      }
      for (const contact of result.contacts) {
        const hit = exactDirectoryContact(contact, name, personId);
        if (!hit) continue;
        const dedupe = `${String(record.id)}\u0000${hit.targetId}`;
        if (keys.has(dedupe)) continue;
        keys.add(dedupe);
        matches.push({ botId: String(record.id), ...hit });
      }
    }
    const candidates = [...new Set(matches.slice(0, MAX_CANDIDATES).map((match) => match.label))];
    if (truncated) {
      return {
        status: 'unmatched',
        candidates,
        message: 'The Ecpan directory search was truncated, so uniqueness cannot be proven; refine the name.',
      };
    }
    if (matches.length > 1) {
      return {
        status: 'ambiguous',
        candidates,
        message: 'More than one Ecpan directory entry matches; disambiguate manually.',
      };
    }
    if (matches.length === 0) {
      return { status: 'unmatched', candidates: [], message: 'No Ecpan directory entry matches exactly.' };
    }
    const [match] = matches;
    return {
      status: 'unique',
      botId: match.botId,
      target: {
        botId: match.botId,
        channel: 'ecpan',
        targetId: match.targetId,
        kind: 'user',
        name: match.name,
        route: { chatId: match.targetId },
      },
      candidates,
      message: 'Confirmed by the Ecpan directory.',
    };
  }

  // ---------------------------------------------------------------- directory

  /** Directory search for one bot, keeping the provider's completeness metadata. */
  async searchContactsDetailed(botId, keyword) {
    const bot = this.#bot(botId);
    const provider = this.#provider(bot);
    if (typeof provider.searchContacts !== 'function') {
      throw messagingError('capability-unavailable', 'This Ecpan provider cannot search the directory.');
    }
    const query = typeof keyword === 'string' ? keyword.trim() : '';
    let result;
    try {
      result = await provider.searchContacts({ query, scope: 'users' });
    } catch (error) {
      throw messagingError('delivery-failed', `Ecpan directory search failed: ${messageOf(error)}`, { cause: error });
    }
    if (!isPlainObject(result) || !Array.isArray(result.contacts)
      || typeof result.complete !== 'boolean' || typeof result.hasMore !== 'boolean'
      || result.complete === result.hasMore) {
      throw messagingError('capability-unavailable', 'The Ecpan directory search returned an invalid result.');
    }
    const contacts = result.contacts.map(publicContact).filter(Boolean);
    return { contacts, complete: result.complete, hasMore: result.hasMore };
  }

  /** Capped directory search, for suggestion lists. */
  async searchContacts(botId, keyword) {
    const { contacts } = await this.searchContactsDetailed(botId, keyword);
    return contacts.slice(0, MAX_PUBLIC_CONTACTS);
  }

  // -------------------------------------------------------------------- send

  /**
   * Send plain or markdown text to one recorded target.
   *
   * `format` is accepted for facade parity; the Ecpan text channel posts literal
   * text, which is exactly how the legacy adapter behaved.
   */
  async sendText(botId, targetId, text, options = {}) {
    const bot = this.#bot(botId);
    const target = await this.#ownedTarget(bot, targetId);
    const provider = this.#provider(bot);
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT_CHARS) {
      throw messagingError('bad-request',
        `Ecpan text must be a non-empty string of at most ${MAX_TEXT_CHARS} characters.`);
    }
    const format = options.format ?? 'plain';
    if (format !== 'plain' && format !== 'markdown') {
      throw messagingError('bad-request', 'Ecpan text format must be plain or markdown.');
    }
    const signal = options.signal;
    cancellation(signal);
    const operationId = operationIdOf(options.idempotencyKey, 'idempotencyKey');
    const fingerprint = requestFingerprint({
      operation: 'text', botId: bot.botId, targetId: target.targetId, text, format,
    });
    return this.#operate({
      bot,
      target,
      operationId,
      fingerprint,
      textPresent: true,
      expected: [],
      run: (context) => this.#dispatch(provider, {
        target: { chatId: target.route.chatId, name: target.name, allowNewSession: true },
        text,
        requestId: operationId,
        ...(signal ? { signal } : {}),
      }, context),
    });
  }

  /**
   * Send text and/or prepared attachments, then prove every attachment by
   * re-reading the chat history.
   *
   * rdmgmt refuses a media receipt whose attachments are not each confirmed
   * `verifiedInHistory`; the provider's own claim is not enough because the
   * official result type carries no such field.
   */
  async sendAttachments(botId, targetId, message = {}, options = {}) {
    const bot = this.#bot(botId);
    const target = await this.#ownedTarget(bot, targetId);
    const provider = this.#provider(bot);
    if (!isPlainObject(message)) {
      throw messagingError('bad-request', 'An Ecpan attachment message is an object.');
    }
    const signal = options.signal ?? message.signal;
    cancellation(signal);
    const requestId = operationIdOf(message.requestId, 'requestId');
    const text = message.text === undefined ? '' : message.text;
    if (typeof text !== 'string' || text.length > MAX_TEXT_CHARS) {
      throw messagingError('bad-request', `Ecpan text must be at most ${MAX_TEXT_CHARS} characters.`);
    }
    const expected = describeAttachments(message.attachments);
    const staged = message.attachments.map((attachment) => ({
      kind: attachment.kind,
      fileName: attachment.fileName,
      mediaType: attachment.mediaType,
      contentBase64: attachment.contentBase64,
    }));
    const fingerprint = requestFingerprint({
      operation: 'attachments',
      botId: bot.botId,
      targetId: target.targetId,
      text,
      attachments: expected.map((file) => ({
        kind: file.kind, fileName: file.fileName, mediaType: file.mediaType,
        size: file.size, sha256: file.sha256,
      })),
    });
    return this.#operate({
      bot,
      target,
      operationId: requestId,
      fingerprint,
      textPresent: text.trim().length > 0,
      expected,
      run: async (context) => {
        const outcome = await this.#dispatch(provider, {
          target: { chatId: target.route.chatId, name: target.name, allowNewSession: true },
          text,
          attachments: staged,
          requestId,
          ...(signal ? { signal } : {}),
        }, context);
        if (outcome.failure) return outcome;
        return this.#verifyAttachments(provider, target, outcome, expected.length);
      },
    });
  }

  /**
   * Prove the staged attachments the provider did not already confirm.
   *
   * The provider verifies every image and file against the chat history before
   * it returns a receipt (`sendReceipt` marks them `verifiedInHistory`, and a
   * miss throws `ecpan-send-unconfirmed`). Re-reading history on top of that
   * would let one lagging CDP page turn a confirmed delivery into "unknown",
   * which is exactly the false negative rdmgmt turns into a stopped daily run.
   * The bounded re-read below therefore only fills gaps the provider left.
   */
  /**
   * Complete attachment verification the provider did not report itself.
   *
   * Order matters, and this is the contract (`#152`): the provider verified every
   * attachment against the chat history while it dispatched (it throws
   * `ecpan-send-unconfirmed` when it cannot), so a `verifiedInHistory: true` it
   * reports is final — a second, lagging read must never withdraw it. The second
   * read only exists for a receipt that carries no such claim (a fake or older
   * shape); if it cannot confirm there either, the send genuinely is unconfirmed
   * and this is the point where that is decided.
   */
  async #verifyAttachments(provider, target, outcome, count) {
    const receipt = outcome.receipt;
    const unconfirmed = receipt.attachments.filter((attachment) => attachment.verifiedInHistory !== true);
    if (unconfirmed.length === 0) return { receipt, failure: null };
    const ids = new Set();
    let read = false;
    try {
      const limit = Math.min(MAX_HISTORY_COUNT, Math.max(count + 2, receipt.providerMessageIds.length + 2));
      const page = await provider.readHistory({
        chatId: target.route.chatId,
        cursor: 0,
        limit,
        direction: 'backward',
      });
      for (const message of page?.messages ?? []) {
        for (const id of [message?.messageId, message?.providerMessageId, message?.providerSeqId]) {
          if (typeof id === 'string' && id) ids.add(id);
        }
      }
      read = true;
    } catch (error) {
      this.#warn('[ecpan-messaging] attachment history verification failed', error);
    }
    const attachments = receipt.attachments.map((attachment) => (
      attachment.verifiedInHistory === true ? attachment : {
        ...attachment,
        verifiedInHistory: read && attachment.providerMessageIds.some((id) => ids.has(id)),
      }
    ));
    const stillUnconfirmed = attachments.filter((attachment) => attachment.verifiedInHistory !== true);
    if (stillUnconfirmed.length === 0) {
      return { receipt: { ...receipt, attachments }, failure: null };
    }
    // Neither the provider nor the history confirms these parts: the publication
    // cannot be called sent, and the caller must not retry it automatically.
    const next = { ...receipt, attachments, outcome: 'unknown' };
    return {
      receipt: next,
      failure: {
        code: 'ecpan-send-unconfirmed',
        partial: next.providerMessageIds.length > 0,
        message: '云空间已发送，但附件未被发送校验或历史回读确认；请核对聊天，不要自动重试。',
      },
    };
  }

  /**
   * Dispatch through the live provider and translate its result into a receipt
   * plus, when the send is not fully confirmed, the failure the caller must see.
   */
  async #dispatch(provider, request, context) {
    let result;
    try {
      result = await provider.sendMessage(request);
    } catch (error) {
      return this.#failureFrom(error, context);
    }
    const receipt = this.#buildReceipt(isPlainObject(result) ? result : {}, context);
    if (receipt.outcome === 'sent') return { receipt, failure: null };
    const failure = {
      code: receipt.providerMessageIds.length > 0 ? 'ecpan-send-unconfirmed' : 'send-result-unknown',
      partial: receipt.providerMessageIds.length > 0,
      message: '云空间未确认发送结果；请核对聊天，不要自动重试。',
    };
    return { receipt, failure };
  }

  #failureFrom(error, context) {
    const source = isPlainObject(error?.receipt) ? error.receipt : null;
    const receipt = source ? this.#buildReceipt(source, context) : this.#failedReceipt(context);
    const cancelled = isAbort(error);
    const providerCode = codeOf(error);
    const code = cancelled ? 'cancelled'
      : source
        ? (source.outcome === 'partial' ? 'ecpan-send-unconfirmed'
          : source.outcome === 'unknown' ? 'send-result-unknown' : 'delivery-failed')
        : PROVIDER_UNAVAILABLE_CODES.has(providerCode) ? 'ecpan-messaging-unavailable'
          : PRE_SEND_CODES.has(providerCode) ? providerCode : 'delivery-failed';
    // Nothing reached the platform, so the operation id must stay usable: a
    // client restart or a dropped channel is exactly the window in which a daily
    // report has to be retried under the same approved draft key.
    const retryable = source === null
      && (cancelled || PROVIDER_UNAVAILABLE_CODES.has(providerCode) || PRE_SEND_CODES.has(providerCode));
    return {
      receipt,
      failure: {
        code,
        partial: code === 'ecpan-send-unconfirmed' ? receipt.providerMessageIds.length > 0 : false,
        message: messageOf(error),
        retryable,
      },
    };
  }

  #receiptShell(context) {
    return {
      version: ECPAN_MESSAGING_RECEIPT_VERSION,
      receiptId: context.receiptId,
      requestId: context.requestId,
      channel: 'ecpan',
      botId: context.bot.botId,
      targetId: context.target.targetId,
      conversationId: context.target.route.chatId,
      startedAt: context.startedAt,
      completedAt: context.completedAt,
    };
  }

  /**
   * `text`/`attachments` exist only on media receipts (`docs/MIGRATION.md` §3):
   * a text-only receipt has neither key, and a media receipt without text carries
   * `text: null`, because rdmgmt refuses anything else on the media path.
   */
  #mediaReceiptKeys(context, text, attachments) {
    if (context.expected.length === 0) return {};
    return { text, attachments };
  }

  #failedReceipt(context) {
    return {
      ...this.#receiptShell({ ...context, completedAt: context.completedAt ?? this.#iso() }),
      outcome: 'failed',
      messageId: null,
      providerMessageIds: [],
      ...this.#mediaReceiptKeys(context, null, []),
    };
  }

  #pendingReceipt(context) {
    return {
      ...this.#receiptShell({ ...context, completedAt: null }),
      outcome: 'unknown',
      messageId: null,
      providerMessageIds: [],
      ...this.#mediaReceiptKeys(context, null, []),
      pending: true,
    };
  }

  #buildReceipt(source, context) {
    const providerMessageIds = providerIdsOf(source.providerMessageIds);
    const { entries, confirmed } = attachmentEntriesOf(source, context.expected);
    const text = textBlockOf(source, providerMessageIds, context.textPresent);
    const outcome = receiptOutcomeOf(source.outcome);
    const misattributed = entries.some((entry, index) => !confirmed[index]);
    return {
      ...this.#receiptShell({
        ...context,
        completedAt: isoTimestampOf(source.completedAt, context.completedAt ?? this.#iso()),
      }),
      outcome: misattributed && outcome === 'sent' ? 'unknown' : outcome,
      messageId: providerMessageIds.at(-1) ?? null,
      providerMessageIds,
      ...this.#mediaReceiptKeys(context, text, entries),
    };
  }

  /**
   * One idempotent operation: settle before dispatch, then record the outcome.
   *
   * The claim is taken synchronously, before the first `await`, and the
   * `pending` row is durable before the provider is touched. Together they make
   * it impossible for two callers holding one approved send to produce two
   * platform messages, whether they race in memory or across a restart.
   */
  async #operate({ bot, target, operationId, fingerprint, textPresent, expected, run }) {
    const key = `${bot.botId}\u0000${operationId}`;
    if (this.#inflight.has(key)) {
      throw messagingError('ecpan-send-in-progress',
        'The same Ecpan operation is already being dispatched; do not retry.');
    }
    this.#inflight.add(key);
    try {
      const store = await this.#store();
      const existing = store.readReceipt(operationId);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          throw messagingError('conflict',
            'This Ecpan operation id was already used with different message parameters.');
        }
        return replay(existing);
      }
      const context = {
        bot,
        target,
        requestId: operationId,
        receiptId: randomUUID(),
        startedAt: this.#iso(),
        completedAt: null,
        textPresent,
        expected,
      };
      const record = {
        operationId,
        fingerprint,
        botId: bot.botId,
        targetId: target.targetId,
        conversationId: target.route.chatId,
        state: 'pending',
        startedAt: context.startedAt,
      };
      await store.writeReceipt({ ...record, receipt: this.#pendingReceipt(context), failure: null });
      const outcome = await this.#serialize(target.route.chatId, () => run(context));
      if (outcome.failure?.retryable) {
        // Nothing reached the platform: drop the pending row so the same approved
        // operation id stays usable, and report the failure without a receipt —
        // there is no published message a receipt could describe.
        await store.deleteReceipt(operationId);
        throw messagingError(outcome.failure.code, outcome.failure.message, { partial: false });
      }
      // Only the machine-readable part of a failure is durable; the operator
      // message is rebuilt from the receipt on replay.
      const settledFailure = outcome.failure
        ? { code: outcome.failure.code, partial: outcome.failure.partial }
        : null;
      await store.writeReceipt({
        ...record, state: 'settled', receipt: outcome.receipt, failure: settledFailure,
      });
      if (outcome.failure) {
        throw messagingError(outcome.failure.code, outcome.failure.message, {
          partial: outcome.failure.partial,
          ...(outcome.receipt.providerMessageIds.length > 0 ? { receipt: outcome.receipt } : {}),
        });
      }
      return { sent: true, receipt: outcome.receipt };
    } finally {
      this.#inflight.delete(key);
    }
  }

  // ---------------------------------------------------------------- receipts

  /**
   * Read back one operation. Accepts either the operation id the caller supplied
   * or the receipt id this service returned; the lookup never sends anything.
   */
  async getReceipt(operationId) {
    const id = operationIdOf(operationId, 'operationId');
    const store = await this.#store();
    const record = store.readReceipt(id) ?? store.readReceiptByReceiptId(id);
    return record ? record.receipt : null;
  }

  // ----------------------------------------------------------------- history

  /** Read-only recent history of a chat this bot actually owns. */
  async listRecentMessages(botId, chatId, options = {}) {
    const bot = this.#bot(botId);
    const requested = userChatIdOf(chatId);
    const store = await this.#store();
    const owned = store.readTarget(bot.botId, requested);
    if (!owned) {
      throw messagingError('unknown-target',
        'Ecpan history is only readable for a chat recorded as a target of this bot.');
    }
    const count = options.count === undefined ? 20 : options.count;
    if (!Number.isSafeInteger(count) || count < 1 || count > MAX_HISTORY_COUNT) {
      throw messagingError('bad-request',
        `An Ecpan history count must be an integer between 1 and ${MAX_HISTORY_COUNT}.`);
    }
    const provider = this.#provider(bot);
    cancellation(options.signal);
    let page;
    try {
      page = await provider.readHistory({
        chatId: owned.route.chatId,
        cursor: 0,
        limit: count,
        direction: 'backward',
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      if (isAbort(error)) throw messagingError('cancelled', 'The Ecpan history read was cancelled.');
      throw messagingError('delivery-failed', `Ecpan history read failed: ${messageOf(error)}`, { cause: error });
    }
    const messages = [];
    for (const message of page?.messages ?? []) {
      const projected = recentMessageOf(message, owned.route.chatId);
      if (projected) messages.push(projected);
    }
    return { messages };
  }

  // ------------------------------------------------------------------- memo

  /**
   * One page of the memo outbox, in `dshIm.memo.v1` shape.
   *
   * The cursor belongs to the connector's own outbox: the official per-chat
   * `seq` also counts outbound messages and is evicted by `maxRecords`, so it
   * can neither order nor retain a memo stream.
   */
  async memoList(input = {}) {
    if (!this.#memo) {
      throw messagingError('ecpan-memo-unavailable',
        'The Ecpan memo sidecar is not attached to this service.');
    }
    return this.#memo.list(input);
  }

  /** Advance one memo consumer cursor after its page was committed. */
  async memoAck(input = {}) {
    if (!this.#memo) {
      throw messagingError('ecpan-memo-unavailable',
        'The Ecpan memo sidecar is not attached to this service.');
    }
    return this.#memo.ack(input);
  }

  /**
   * Operational state of the memo sidecar.
   *
   * Never throws: a unit that failed to open must be reportable from here, which
   * is the difference between "no messages arrived" and "capture is disabled".
   */
  async memoStatus() {
    if (!this.#memo || typeof this.#memo.status !== 'function') {
      return {
        version: ECPAN_MEMO_DTO_VERSION,
        available: false,
        counter: null,
        capturedCount: 0,
        storedCount: null,
        lastError: {
          code: 'ecpan-memo-unavailable',
          message: 'The Ecpan memo sidecar is not attached to this service.',
        },
      };
    }
    return this.#memo.status();
  }
}

/**
 * Replay a settled operation without touching the platform.
 *
 * A `pending` row without an in-process owner can only come from a process that
 * died mid-send, so its outcome is unknown by definition and must not be retried.
 */
function replay(record) {
  if (record.state === 'pending') {
    throw messagingError('send-result-unknown',
      'A previous Ecpan operation with this id never settled; reconcile the chat before retrying.', {
        receipt: record.receipt,
        partial: record.receipt.providerMessageIds.length > 0,
      });
  }
  if (record.failure) {
    throw messagingError(record.failure.code,
      'This Ecpan operation already settled without a confirmed delivery.', {
        partial: record.failure.partial,
        ...(record.receipt.providerMessageIds.length > 0 ? { receipt: record.receipt } : {}),
      });
  }
  return { sent: true, receipt: record.receipt };
}

/** Build the frozen service object the plugin publishes as `ctx.ecpanMessaging`. */
export function createEcpanMessaging(options) {
  const service = new EcpanMessagingService({
    registry: options?.registry,
    imConnector: options?.imConnector,
    storageDomain: options?.storageDomain,
    store: options?.store,
    memo: options?.memo,
    logger: options?.logger,
    now: options?.now ?? Date.now,
  });
  const bound = {
    contractVersion: ECPAN_MESSAGING_CONTRACT_VERSION,
    receiptVersion: ECPAN_MESSAGING_RECEIPT_VERSION,
    listBots: () => service.listBots(),
    listTargets: (botId) => service.listTargets(botId),
    resolveTarget: (input) => service.resolveTarget(input),
    createTarget: (botId, target) => service.createTarget(botId, target),
    sendText: (botId, targetId, text, sendOptions) => service.sendText(botId, targetId, text, sendOptions),
    sendAttachments: (botId, targetId, message, sendOptions) => (
      service.sendAttachments(botId, targetId, message, sendOptions)
    ),
    getReceipt: (operationId) => service.getReceipt(operationId),
    listRecentMessages: (botId, chatId, historyOptions) => (
      service.listRecentMessages(botId, chatId, historyOptions)
    ),
    searchContacts: (botId, keyword) => service.searchContacts(botId, keyword),
    searchContactsDetailed: (botId, keyword) => service.searchContactsDetailed(botId, keyword),
    // The memo facade keeps the legacy `dshIm.memo.v1` shape: rdmgmt gates on
    // `memo.version === 1` and then calls exactly `list` and `ack`.
    memo: Object.freeze({
      version: ECPAN_MEMO_DTO_VERSION,
      list: (input) => service.memoList(input),
      ack: (input) => service.memoAck(input),
      status: () => service.memoStatus(),
    }),
  };
  // The close hook stays reachable for the plugin disposer without being part of
  // the frozen contract surface a consumer may rely on.
  Object.defineProperty(bound, 'close', { enumerable: false, value: () => service.close() });
  return Object.freeze(bound);
}
