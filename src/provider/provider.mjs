import { randomUUID } from 'node:crypto';
import { EcpanChannel } from './ecpan-channel.mjs';
import { ECPAN_CDP_DEFAULT_ORIGIN, normalizeEcpanCdpOrigin } from './cdp-client.mjs';
import { createEcpanMediaResolver } from './ecpan-media.mjs';
import { normalizeEcpanMessage } from './ecpan-messages.mjs';
import { describeGroupHit, describeSearchHit } from './contacts.mjs';
import {
  ECPAN_OUTBOUND_LIMITS,
  withEcpanOutboundAttachments,
} from './ecpan-outbound.mjs';
import {
  assertEcpanCursorStore,
  createMemoryCursorStore,
  normalizeEcpanCursor,
} from './cursor-store.mjs';

export const ECPAN_NATIVE_CREDENTIAL = 'ecpan-cdp-local';
export const DEFAULT_ECPAN_HEARTBEAT_INTERVAL_MS = 30_000;
export const ECPAN_TEXT_CHUNK_LIMIT = 4_000;

const DEFAULT_HISTORY_PAGE_SIZE = 50;
const DEFAULT_MAX_HISTORY_PAGES = 5;
const DEFAULT_MAX_HISTORY_MESSAGES = 200;
const REQUIRED_CHANNEL_METHODS = Object.freeze([
  'getSessionList', 'getMessageList', 'onMessage', 'sendText', 'close',
]);

let latestAccountGeneration = 0;

function providerError(code, message, options = {}) {
  const error = new Error(message, options);
  error.code = code;
  return error;
}

function cleanId(value) {
  if (Number.isSafeInteger(value)) return String(value);
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function rawMessageId(raw) {
  return cleanId(raw?.msgId) ?? cleanId(raw?.message?.seqId);
}

function rawSendTime(raw) {
  const value = Number(raw?.sendTime);
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function positiveInteger(value, fallback, { maximum = Number.MAX_SAFE_INTEGER, name = 'limit' } = {}) {
  const resolved = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > maximum) {
    throw new TypeError(`Ecpan ${name} must be an integer between 1 and ${maximum}`);
  }
  return resolved;
}

function normalizeBaseline(value) {
  const baseline = value ?? 'latest';
  if (baseline !== 'latest' && baseline !== 'startup') {
    throw new TypeError("Ecpan baseline must be 'latest' or 'startup'");
  }
  return baseline;
}

function normalizeClock(value = {}) {
  if (typeof value === 'function') return { now: value, setTimeout, clearTimeout };
  if (!value || typeof value !== 'object') throw new TypeError('Ecpan clock must be an object or function');
  return {
    now: typeof value.now === 'function' ? value.now : Date.now,
    setTimeout: typeof value.setTimeout === 'function' ? value.setTimeout : setTimeout,
    clearTimeout: typeof value.clearTimeout === 'function' ? value.clearTimeout : clearTimeout,
  };
}

function nextAccountGeneration() {
  const candidate = Date.now() * 1_000;
  latestAccountGeneration = Math.max(candidate, latestAccountGeneration + 1);
  if (!Number.isSafeInteger(latestAccountGeneration)) {
    throw providerError('ecpan-account-generation-exhausted', 'Ecpan account generation is exhausted');
  }
  return latestAccountGeneration;
}

function initialStatus(baseline) {
  return {
    startedAt: null,
    ready: false,
    connectionState: 'idle',
    lastCheckedAt: null,
    lastConnectedAt: null,
    lastError: null,
    lastOperation: null,
    accountGeneration: 0,
    messagesReceived: 0,
    baseline,
  };
}

function abortError(message = 'Ecpan provider is closed') {
  return new DOMException(message, 'AbortError');
}

function combinedSignal(left, right) {
  if (!left) return right;
  if (!right || left === right) return left;
  return AbortSignal.any([left, right]);
}

function channelIdentity(value) {
  const accountId = cleanId(value?.accountId ?? value?.userId);
  const displayName = cleanId(value?.displayName ?? value?.userName);
  if (!accountId || !displayName) {
    throw providerError('ecpan-identity-unavailable', '无法读取云空间当前登录用户，请确认登录状态后重试。');
  }
  return Object.freeze({ accountId, displayName });
}

async function readChannelIdentity(channel, expectedAccountId, signal) {
  const value = typeof channel.readIdentity === 'function'
    ? await channel.readIdentity({ signal })
    : channel.identity;
  const identity = channelIdentity(value);
  if (expectedAccountId && identity.accountId !== expectedAccountId) {
    throw providerError('ecpan-identity-mismatch', '云空间当前账号与配置的账号不一致。');
  }
  return identity;
}

function assertChannel(channel) {
  if (!channel || REQUIRED_CHANNEL_METHODS.some((method) => typeof channel[method] !== 'function')) {
    throw new TypeError('Ecpan channel factory returned an invalid channel');
  }
}

function defaultChannelFactory(options) {
  return EcpanChannel.connect(options);
}

function providerIds(result) {
  const values = Array.isArray(result?.providerMessageIds)
    ? result.providerMessageIds
    : [result?.providerMessageId ?? result?.messageId];
  return [...new Set(values.map(cleanId).filter((id) => id && id !== '0' && !id.startsWith('-')))];
}

function splitText(value, limit = ECPAN_TEXT_CHUNK_LIMIT) {
  const chunks = [];
  let offset = 0;
  while (offset < value.length) {
    let end = Math.min(value.length, offset + limit);
    if (end < value.length) {
      const previous = value.charCodeAt(end - 1);
      const next = value.charCodeAt(end);
      if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
    }
    chunks.push(value.slice(offset, end));
    offset = end;
  }
  return chunks;
}

function normalizeRequestId(value) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:@-]{1,128}$/u.test(value)) {
    throw providerError('bad-request', 'Invalid Ecpan request id');
  }
  return value;
}

function normalizeTarget(target) {
  const chatId = cleanId(typeof target === 'string' ? target : target?.chatId);
  if (!chatId) throw providerError('invalid-target', 'Invalid Ecpan delivery target');
  const name = cleanId(typeof target === 'object' ? target?.name : null);
  return {
    chatId,
    ...(name ? { name } : {}),
    ...(name && typeof target === 'object' && target?.allowNewSession === true
      ? { allowNewSession: true }
      : {}),
  };
}

function normalizedConversation(session) {
  const chatId = cleanId(session?.chatId);
  if (!chatId) return null;
  const chatName = cleanId(session?.chatName);
  const lastMsgId = cleanId(session?.lastMsgId);
  return {
    chatId,
    ...(chatName ? { chatName } : {}),
    isGroupChat: typeof session?.isGroupChat === 'boolean' ? session.isGroupChat : chatId.startsWith('g'),
    ...(lastMsgId ? { lastMsgId } : {}),
    ...(session?.disabled === true ? { disabled: true } : {}),
    ...(session?.hasGag === true ? { hasGag: true } : {}),
  };
}

function sendReceipt(context, outcome, ids, error = null) {
  const verifiedInHistory = context.media
    ? ids.length > 0
    : outcome === 'sent' || (outcome === 'partial' && ids.length > 0);
  return {
    version: 1,
    receiptId: context.receiptId,
    requestId: context.requestId,
    channel: 'ecpan',
    conversationId: context.chatId,
    outcome,
    startedAt: context.startedAt,
    completedAt: new Date(context.clock.now()).toISOString(),
    messageId: ids.at(-1) ?? null,
    providerMessageIds: [...ids],
    verifiedInHistory,
    ...(context.media ? {
      text: context.textIds.length > 0 ? {
        messageId: context.textIds.at(-1),
        providerMessageIds: [...context.textIds],
      } : null,
      attachments: context.attachmentReceipts.map(file => ({ ...file, providerMessageIds: [...file.providerMessageIds] })),
    } : {}),
    ...(error ? {
      error: {
        code: typeof error?.code === 'string' ? error.code : 'ecpan-send-failed',
        message: typeof error?.message === 'string' ? error.message : String(error),
      },
    } : {}),
  };
}

export class EcpanProvider {
  #expectedAccountId;
  #origin;
  #baseline;
  #heartbeatIntervalMs;
  #historyPageSize;
  #maxHistoryPages;
  #maxHistoryMessages;
  #logger;
  #onMessage;
  #onStatus;
  #channelFactory;
  #connectOptions;
  #clock;
  #identityValue = null;
  #statusValue;
  #channel = null;
  #media = null;
  #abortController = null;
  #unsubscribe = null;
  #heartbeatTimer = null;
  #heartbeat = null;
  #startPromise = null;
  #closePromise = null;
  #stopped = true;
  #startedAtMs = 0;
  #conversations = new Map();
  #syncs = new Map();
  #syncAgain = new Set();
  #activeTasks = new Set();
  #cursorStore;
  #cursorWrites = new Set();
  #accountBlocked = false;
  #outbound = new Map();
  #outboundDirectory;
  #outboundCleanup;

  constructor(options = {}) {
    const expectedAccountId = cleanId(options.expectedAccountId);
    if (!expectedAccountId) throw new TypeError('Ecpan expectedAccountId is required');
    this.#expectedAccountId = expectedAccountId;
    this.#origin = normalizeEcpanCdpOrigin(options.origin ?? ECPAN_CDP_DEFAULT_ORIGIN);
    this.#baseline = normalizeBaseline(options.baseline);
    this.#heartbeatIntervalMs = positiveInteger(
      options.heartbeatIntervalMs,
      DEFAULT_ECPAN_HEARTBEAT_INTERVAL_MS,
      { name: 'heartbeatIntervalMs' },
    );
    this.#historyPageSize = positiveInteger(options.historyPageSize, DEFAULT_HISTORY_PAGE_SIZE, {
      maximum: 100, name: 'historyPageSize',
    });
    this.#maxHistoryPages = positiveInteger(options.maxHistoryPages, DEFAULT_MAX_HISTORY_PAGES, {
      name: 'maxHistoryPages',
    });
    this.#maxHistoryMessages = positiveInteger(options.maxHistoryMessages, DEFAULT_MAX_HISTORY_MESSAGES, {
      name: 'maxHistoryMessages',
    });
    this.#logger = options.logger ?? console;
    this.#onMessage = options.onMessage ?? (async () => {});
    this.#onStatus = options.onStatus ?? null;
    if (typeof this.#onMessage !== 'function' || (this.#onStatus !== null && typeof this.#onStatus !== 'function')) {
      throw new TypeError('Ecpan onMessage and onStatus must be functions');
    }
    this.#channelFactory = options.channelFactory ?? options.createChannel ?? defaultChannelFactory;
    if (typeof this.#channelFactory !== 'function') throw new TypeError('Ecpan channelFactory must be a function');
    this.#clock = normalizeClock(options.clock);
    this.#cursorStore = assertEcpanCursorStore(options.cursorStore ?? createMemoryCursorStore());
    this.#outboundDirectory = options.outboundDirectory;
    this.#outboundCleanup = options.outboundCleanup;
    this.#connectOptions = Object.fromEntries([
      'fetchImpl', 'createWebSocket', 'timeoutMs',
    ].flatMap((key) => options[key] === undefined ? [] : [[key, options[key]]]));
    this.#statusValue = initialStatus(this.#baseline);
  }

  get identity() {
    return this.#identityValue ? Object.freeze({ ...this.#identityValue }) : null;
  }

  status() {
    return structuredClone(this.#statusValue);
  }

  start() {
    if (this.#startPromise) return this.#startPromise;
    const operation = (async () => {
      if (this.#closePromise) {
        await this.#closePromise;
        this.#closePromise = null;
      }
      return this.#start();
    })();
    this.#startPromise = operation;
    void operation.catch(() => {
      if (this.#startPromise === operation) this.#startPromise = null;
    });
    return operation;
  }

  async #start() {
    this.#stopped = false;
    this.#accountBlocked = false;
    this.#startedAtMs = this.#clock.now();
    const controller = new AbortController();
    this.#abortController = controller;
    this.#conversations.clear();
    this.#syncs.clear();
    this.#syncAgain.clear();
    this.#identityValue = null;
    this.#statusValue = {
      ...initialStatus(this.#baseline),
      startedAt: new Date(this.#startedAtMs).toISOString(),
      connectionState: 'connecting',
      accountGeneration: this.#statusValue.accountGeneration,
      messagesReceived: this.#statusValue.messagesReceived,
    };
    this.#emitStatus();
    let channel = null;
    try {
      channel = await this.#channelFactory({
        origin: this.#origin,
        logger: this.#logger,
        ...this.#connectOptions,
        signal: controller.signal,
      });
      assertChannel(channel);
      this.#assertStarting(controller);
      this.#channel = channel;
      const identity = await readChannelIdentity(channel, this.#expectedAccountId, controller.signal);
      this.#assertStarting(controller);
      this.#identityValue = identity;
      this.#statusValue.accountGeneration = nextAccountGeneration();
      this.#media = createEcpanMediaResolver({ channel });
      const cursors = await this.#loadCursors();
      this.#assertStarting(controller);
      const sessions = await channel.getSessionList({ signal: controller.signal });
      this.#assertStarting(controller);
      const restored = this.#establishBaseline(sessions, cursors);
      this.#unsubscribe = await channel.onMessage((raw) => this.#onRawMessage(raw));
      this.#assertStarting(controller);
      const currentSessions = await channel.getSessionList({ signal: controller.signal });
      this.#assertStarting(controller);
      const changed = new Set([...restored, ...this.#updateSessions(currentSessions)]);
      const now = this.#clock.now();
      this.#statusValue.ready = true;
      this.#statusValue.connectionState = 'connected';
      this.#statusValue.lastCheckedAt = now;
      this.#statusValue.lastConnectedAt = now;
      this.#statusValue.lastError = null;
      this.#statusValue.lastOperation = null;
      this.#emitStatus();
      this.#scheduleHeartbeat();
      // Startup catch-up tolerates the client's read side only. The Cloud Space
      // client refuses `getMessageList` for chats it has not loaded yet
      // (`ecpan-history-invalid`), and one such chat used to reject start(),
      // leaving the whole bot — every send, receipt and scheduled report on it —
      // offline until someone restarted the host. Durable failures still abort:
      // a cursor that could not be persisted must never leave a chat looking
      // caught up.
      const catchUp = [...changed].map(async (chatId) => {
        try {
          await this.#requestSync(chatId);
        } catch (error) {
          if (error?.code === 'ecpan-cursor-write-failed') throw error;
          this.#reportError(error, 'message.sync');
        }
      });
      const settled = await Promise.allSettled(catchUp);
      const rejected = settled.find((entry) => entry.status === 'rejected');
      if (rejected) throw rejected.reason;
      return this.status();
    } catch (error) {
      this.#stopped = true;
      controller.abort(abortError('Ecpan provider start failed'));
      if (this.#heartbeatTimer !== null) this.#clock.clearTimeout(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
      try { await this.#unsubscribe?.(); } catch { /* close below is the final cleanup barrier */ }
      this.#unsubscribe = null;
      await Promise.allSettled([...this.#activeTasks, ...this.#cursorWrites]);
      try { await channel?.close(); } catch { /* preserve the connection/start error */ }
      this.#channel = null;
      this.#media = null;
      this.#identityValue = null;
      this.#conversations.clear();
      this.#statusValue.ready = false;
      this.#statusValue.connectionState = 'failed';
      this.#reportError(error, 'connection.restore');
      throw error;
    }
  }

  #assertStarting(controller) {
    if (this.#stopped || controller.signal.aborted || this.#abortController !== controller) {
      throw controller.signal.reason ?? abortError();
    }
  }

  async #loadCursors() {
    const stored = await this.#cursorStore.load();
    if (!Array.isArray(stored)) {
      throw providerError('ecpan-cursor-store-invalid', 'Ecpan cursorStore.load() must return an array');
    }
    const cursors = new Map();
    for (const value of stored) {
      const cursor = normalizeEcpanCursor(value);
      if (cursors.has(cursor.chatId)) {
        throw providerError('ecpan-cursor-store-invalid', 'Ecpan cursorStore.load() returned a duplicate chat');
      }
      cursors.set(cursor.chatId, cursor);
    }
    return cursors;
  }

  #establishBaseline(sessions, cursors) {
    if (!Array.isArray(sessions)) throw new TypeError('Ecpan session list must be an array');
    const changed = new Set();
    const knownChats = new Set();
    for (const session of sessions) {
      const chatId = cleanId(session?.chatId);
      if (!chatId) continue;
      knownChats.add(chatId);
      const observedLastMsgId = cleanId(session.lastMsgId);
      const stored = cursors.get(chatId) ?? null;
      this.#conversations.set(chatId, {
        session,
        // A durable position always wins. `latest` only initializes chats that
        // have no position; it must never skip downtime after a restart.
        lastMsgId: stored?.messageId ?? null,
        observedLastMsgId,
      });
      if (stored && observedLastMsgId === null) changed.add(chatId);
      if (observedLastMsgId !== null && observedLastMsgId !== stored?.messageId) changed.add(chatId);
    }
    // A session can disappear from the client list while it still has a
    // durable cursor. Poll it directly rather than abandoning its recovery.
    for (const [chatId, cursor] of cursors) {
      if (knownChats.has(chatId)) continue;
      this.#conversations.set(chatId, {
        session: null,
        lastMsgId: cursor.messageId,
        observedLastMsgId: null,
      });
      changed.add(chatId);
    }
    return [...changed];
  }

  #updateSessions(sessions) {
    if (!Array.isArray(sessions)) throw new TypeError('Ecpan session list must be an array');
    const changed = [];
    for (const session of sessions) {
      const chatId = cleanId(session?.chatId);
      if (!chatId) continue;
      const observedLastMsgId = cleanId(session.lastMsgId);
      const current = this.#conversations.get(chatId);
      if (!current) {
        this.#conversations.set(chatId, { session, lastMsgId: null, observedLastMsgId });
        if (observedLastMsgId !== null) changed.push(chatId);
        continue;
      }
      current.session = session;
      current.observedLastMsgId = observedLastMsgId;
      if (observedLastMsgId !== null && observedLastMsgId !== current.lastMsgId) changed.push(chatId);
    }
    return changed;
  }

  async #onRawMessage(raw) {
    if (this.#stopped || this.#accountBlocked) return;
    const chatId = cleanId(raw?.chatId);
    const messageId = rawMessageId(raw);
    if (!chatId || !messageId) return;
    let current = this.#conversations.get(chatId);
    if (!current) {
      current = { session: null, lastMsgId: null, observedLastMsgId: null };
      this.#conversations.set(chatId, current);
    }
    current.observedLastMsgId = messageId;
    if (current.lastMsgId === messageId) return;
    await this.#settleSync(chatId, { repeat: true });
  }

  #normalize(raw, session) {
    return normalizeEcpanMessage(raw, {
      currentUserId: this.#identityValue?.accountId,
      currentUserName: this.#identityValue?.displayName,
      session,
      media: this.#media,
    });
  }

  async #deliver(chatId, raw, current, { baselineOnly = false } = {}) {
    const messageId = rawMessageId(raw);
    if (!messageId || current.lastMsgId === messageId) return false;
    if (this.#accountBlocked) return false;
    const message = this.#normalize(raw, current.session);
    if (message && !baselineOnly) {
      await this.#onMessage(message);
    }
    // Once intake accepted the message, close still waits for this durable
    // write. If it fails, the in-memory anchor stays put and a later poll or
    // redelivery repeats intake; official IM/memo own duplicate suppression.
    await this.#commitCursor(chatId, current, {
      chatId,
      messageId,
      sentAt: rawSendTime(raw),
      baselineOnly,
    });
    if (message && !baselineOnly && !this.#stopped) {
      this.#statusValue.messagesReceived += 1;
      this.#statusValue.lastMessageAt = this.#clock.now();
    }
    return true;
  }

  async #commitCursor(chatId, current, cursor) {
    if (this.#accountBlocked) {
      throw providerError('ecpan-identity-mismatch', '云空间账号已切换，拒绝推进原账号的消息锚点。');
    }
    if (this.#conversations.get(chatId) !== current) return false;
    const write = Promise.resolve().then(async () => {
      try {
        return await this.#cursorStore.save(normalizeEcpanCursor(cursor));
      } catch (error) {
        // Tag the durable failure so startup can tell "the cursor medium
        // rejected this write" (fatal, fail closed) apart from "the client
        // refused this chat's history for now" (tolerated, retried by the
        // heartbeat) without inspecting message text.
        throw providerError(
          'ecpan-cursor-write-failed',
          error instanceof Error ? error.message : String(error),
          { cause: error },
        );
      }
    });
    this.#cursorWrites.add(write);
    try {
      await write;
    } finally {
      this.#cursorWrites.delete(write);
    }
    if (this.#conversations.get(chatId) !== current) return false;
    current.lastMsgId = cursor.messageId;
    return true;
  }

  #requestSync(chatId, { repeat = false } = {}) {
    if (this.#stopped || this.#accountBlocked || !this.#channel) return Promise.resolve();
    const existing = this.#syncs.get(chatId);
    if (existing) {
      if (repeat) this.#syncAgain.add(chatId);
      return existing;
    }
    const task = this.#syncChat(chatId).finally(() => {
      this.#activeTasks.delete(task);
      if (this.#syncs.get(chatId) === task) this.#syncs.delete(chatId);
      const rerun = this.#syncAgain.delete(chatId);
      if (rerun && !this.#stopped) void this.#settleSync(chatId);
    });
    this.#syncs.set(chatId, task);
    this.#activeTasks.add(task);
    return task;
  }

  async #settleSync(chatId, options) {
    try {
      await this.#requestSync(chatId, options);
    } catch (error) {
      if (!this.#stopped) this.#reportError(error, 'message.sync');
    }
  }

  async #syncChat(chatId) {
    const anchor = this.#conversations.get(chatId)?.lastMsgId ?? null;
    if (anchor === null) {
      await this.#syncNewChat(chatId);
      return;
    }
    let pages = 0;
    let processed = 0;
    while (!this.#stopped && !this.#accountBlocked
      && pages < this.#maxHistoryPages && processed < this.#maxHistoryMessages) {
      const current = this.#conversations.get(chatId);
      const currentAnchor = current?.lastMsgId;
      if (!current || currentAnchor === null || currentAnchor === undefined) return;
      const remaining = this.#maxHistoryMessages - processed;
      const result = await this.#channel.getMessageList({
        chatId,
        lastMsgId: currentAnchor,
        count: Math.min(this.#historyPageSize, remaining),
        reqId: this.#clock.now(),
        forward: true,
        signal: this.#abortController?.signal,
      });
      pages += 1;
      if (!Array.isArray(result?.msgList)) throw new TypeError('Ecpan history response must contain a message list');
      const ordered = result.msgList
        .map((raw, index) => ({ raw, index }))
        .sort((left, right) => rawSendTime(left.raw) - rawSendTime(right.raw) || left.index - right.index)
        .map(({ raw }) => raw)
        .filter((raw) => {
          const id = rawMessageId(raw);
          return id !== null && id !== currentAnchor;
        })
        .slice(0, remaining);
      if (ordered.length === 0) return;
      for (const raw of ordered) {
        if (this.#stopped) return;
        const live = this.#conversations.get(chatId);
        if (!live) return;
        if (await this.#deliver(chatId, raw, live)) processed += 1;
      }
      const live = this.#conversations.get(chatId);
      if (!live || live.lastMsgId === currentAnchor || processed >= this.#maxHistoryMessages) return;
      if (live.observedLastMsgId !== null && live.lastMsgId === live.observedLastMsgId) return;
      if (result.bEnd === true) return;
    }
  }

  async #syncNewChat(chatId) {
    const current = this.#conversations.get(chatId);
    if (!current || this.#stopped) return;
    if (this.#baseline === 'latest') {
      const messageId = current.observedLastMsgId;
      if (messageId !== null) {
        await this.#commitCursor(chatId, current, {
          chatId,
          messageId,
          sentAt: 0,
          baselineOnly: true,
        });
      }
      return;
    }
    const startedBefore = this.#startedAtMs - 1_000;
    const collected = [];
    let cursor = 0;
    let pages = 0;
    let complete = false;
    while (!this.#stopped && !this.#accountBlocked
      && pages < this.#maxHistoryPages && collected.length < this.#maxHistoryMessages) {
      const result = await this.#channel.getMessageList({
        chatId,
        lastMsgId: cursor,
        count: Math.min(this.#historyPageSize, this.#maxHistoryMessages - collected.length),
        reqId: this.#clock.now(),
        forward: false,
        signal: this.#abortController?.signal,
      });
      pages += 1;
      if (!Array.isArray(result?.msgList)) throw new TypeError('Ecpan history response must contain a message list');
      if (result.msgList.length === 0) {
        if (result.bEnd === true && current.observedLastMsgId === null) {
          complete = true;
          break;
        }
        throw providerError('ecpan-history-incomplete', '云空间增量历史尚未包含已观察到的消息。');
      }
      if (collected.length + result.msgList.length > this.#maxHistoryMessages) {
        throw providerError('ecpan-history-incomplete', '云空间增量历史超过消息上限。');
      }
      const page = result.msgList.map((raw, index) => ({ raw, order: collected.length + index }));
      collected.push(...page);
      const reachedBaseline = page.some(({ raw }) => {
        const sentAt = rawSendTime(raw);
        return sentAt > 0 && sentAt < startedBefore;
      });
      if (reachedBaseline || result.bEnd === true) {
        complete = true;
        break;
      }
      const oldest = [...page].sort((left, right) => rawSendTime(left.raw) - rawSendTime(right.raw)
        || left.order - right.order)[0];
      const nextCursor = rawMessageId(oldest.raw);
      if (nextCursor === null || nextCursor === String(cursor)) {
        throw providerError('ecpan-history-incomplete', '云空间历史游标未能继续前进。');
      }
      cursor = nextCursor;
    }
    if (this.#stopped) return;
    if (!complete) throw providerError('ecpan-history-incomplete', '云空间增量捕获超过页数或消息上限。');
    const ordered = collected.sort((left, right) => rawSendTime(left.raw) - rawSendTime(right.raw)
      || left.order - right.order);
    const processedIds = new Set();
    for (const { raw } of ordered) {
      if (this.#stopped) return;
      const live = this.#conversations.get(chatId);
      if (!live) return;
      const id = rawMessageId(raw);
      if (!id || processedIds.has(id)) continue;
      processedIds.add(id);
      const sentAt = rawSendTime(raw);
      await this.#deliver(chatId, raw, live, { baselineOnly: sentAt > 0 && sentAt < startedBefore });
    }
  }

  #scheduleHeartbeat() {
    if (this.#stopped) return;
    this.#heartbeatTimer = this.#clock.setTimeout(() => {
      this.#heartbeatTimer = null;
      const operation = this.#runHeartbeat().catch((error) => {
        if (!this.#stopped) {
          if (error?.code === 'ecpan-identity-mismatch') this.#accountBlocked = true;
          this.#statusValue.ready = false;
          this.#statusValue.connectionState = 'failed';
          this.#reportError(error, 'connection.monitor');
        }
      }).finally(() => {
        if (this.#heartbeat === operation) this.#heartbeat = null;
        this.#scheduleHeartbeat();
      });
      this.#heartbeat = operation;
    }, this.#heartbeatIntervalMs);
    this.#heartbeatTimer?.unref?.();
  }

  async #runHeartbeat() {
    const channel = this.#channel;
    if (this.#stopped || !channel) return;
    const signal = this.#abortController?.signal;
    const identity = await readChannelIdentity(channel, this.#expectedAccountId, signal);
    this.#accountBlocked = false;
    this.#identityValue = identity;
    if (typeof channel.isSupported === 'function' && !await channel.isSupported({ signal })) {
      throw providerError('ecpan-bridge-unavailable', '云空间原生 JSSDK 桥不可用。');
    }
    const sessions = await channel.getSessionList({ signal });
    if (this.#stopped) return;
    const now = this.#clock.now();
    this.#statusValue.ready = true;
    this.#statusValue.connectionState = 'connected';
    this.#statusValue.lastCheckedAt = now;
    this.#statusValue.lastConnectedAt = now;
    this.#statusValue.lastError = null;
    this.#statusValue.lastOperation = null;
    this.#emitStatus();
    const changed = this.#updateSessions(sessions);
    await Promise.all(changed.map((chatId) => this.#settleSync(chatId)));
  }

  #reportError(error, operation) {
    this.#statusValue.lastError = typeof error?.message === 'string' ? error.message : String(error);
    this.#statusValue.lastOperation = operation;
    this.#emitStatus();
  }

  #emitStatus() {
    if (!this.#onStatus) return;
    try { this.#onStatus(this.status()); } catch (error) {
      this.#logger.error?.('[ecpan-provider] status listener failed:', error?.message ?? error);
    }
  }

  #readyChannel() {
    if (this.#stopped || !this.#statusValue.ready || !this.#channel) {
      throw providerError('bot-not-connected', 'Ecpan provider is not connected');
    }
    return this.#channel;
  }

  async listConversations({ signal } = {}) {
    const channel = this.#readyChannel();
    const sessions = await channel.getSessionList({
      signal: combinedSignal(signal, this.#abortController?.signal),
    });
    const changed = this.#updateSessions(sessions);
    await Promise.all(changed.map((chatId) => this.#settleSync(chatId)));
    return sessions.map(normalizedConversation).filter(Boolean);
  }

  async readHistory({ chatId: requestedChatId, cursor = 0, direction = 'backward', limit, signal } = {}) {
    const channel = this.#readyChannel();
    const chatId = cleanId(requestedChatId);
    if (!chatId) throw providerError('invalid-target', 'Ecpan chatId is required');
    if (direction !== 'backward' && direction !== 'forward') {
      throw new TypeError("Ecpan history direction must be 'backward' or 'forward'");
    }
    const count = positiveInteger(limit, this.#historyPageSize, { maximum: 100, name: 'history limit' });
    if ((typeof cursor !== 'string' && !Number.isSafeInteger(cursor))
      || (typeof cursor === 'string' && !cursor.trim())) {
      throw new TypeError('Ecpan history cursor must be 0 or a message id');
    }
    let session = this.#conversations.get(chatId)?.session ?? null;
    if (!session && typeof channel.findSession === 'function') {
      session = await channel.findSession(chatId, {
        signal: combinedSignal(signal, this.#abortController?.signal),
      });
    }
    const result = await channel.getMessageList({
      chatId,
      lastMsgId: cursor,
      count,
      reqId: this.#clock.now(),
      forward: direction === 'forward',
      signal: combinedSignal(signal, this.#abortController?.signal),
    });
    if (!Array.isArray(result?.msgList)) throw new TypeError('Ecpan history response must contain a message list');
    const ordered = result.msgList
      .map((raw, index) => ({ raw, index }))
      .sort((left, right) => rawSendTime(left.raw) - rawSendTime(right.raw) || left.index - right.index);
    const messages = ordered.flatMap(({ raw }) => {
      if (cleanId(raw?.chatId) !== chatId) {
        throw providerError('ecpan-history-chat-mismatch', '云空间历史返回了不属于目标会话的消息。');
      }
      const message = this.#normalize(raw, session);
      return message ? [message] : [];
    });
    const hasMore = result.bEnd === false && ordered.length > 0;
    const nextRaw = hasMore
      ? (direction === 'forward' ? ordered.at(-1).raw : ordered[0].raw)
      : null;
    const next = rawMessageId(nextRaw);
    return {
      messages,
      ...(next ? { next } : {}),
      bEnd: result.bEnd,
    };
  }

  async readMessage({ chatId: requestedChatId, messageId: requestedMessageId, signal } = {}) {
    const chatId = cleanId(requestedChatId);
    const messageId = cleanId(requestedMessageId);
    if (!chatId) throw providerError('invalid-target', 'Ecpan chatId is required');
    if (!messageId) throw providerError('bad-request', 'Ecpan messageId is required');
    let cursor = 0;
    let pages = 0;
    let inspected = 0;
    let exhausted = false;
    while (pages < this.#maxHistoryPages && inspected < this.#maxHistoryMessages) {
      const limit = Math.min(this.#historyPageSize, this.#maxHistoryMessages - inspected);
      const page = await this.readHistory({ chatId, cursor, direction: 'backward', limit, signal });
      pages += 1;
      inspected += page.messages.length;
      const match = page.messages.find(message => message.messageId === messageId
        || message.providerMessageId === messageId || message.providerSeqId === messageId);
      if (match) {
        if (match.conversationId !== chatId) {
          throw providerError('ecpan-history-chat-mismatch', '目标消息不属于请求的会话。');
        }
        return match;
      }
      if (page.bEnd === true || !page.next || page.next === String(cursor)) {
        exhausted = true;
        break;
      }
      cursor = page.next;
    }
    if (!exhausted && (pages >= this.#maxHistoryPages || inspected >= this.#maxHistoryMessages)) {
      throw providerError('ecpan-history-incomplete', '云空间消息查找超过历史页数或消息上限。');
    }
    throw providerError('ecpan-message-not-found', `云空间会话 ${chatId} 中不存在消息 ${messageId}。`);
  }

  async searchContacts({ query, scope = 'users', signal } = {}) {
    const channel = this.#readyChannel();
    const value = typeof query === 'string' ? query.trim() : '';
    if (!value) return { contacts: [], complete: true, hasMore: false };
    if (!['users', 'groups', 'all'].includes(scope)) {
      throw new TypeError("Ecpan contact scope must be 'users', 'groups', or 'all'");
    }
    const requestSignal = combinedSignal(signal, this.#abortController?.signal);
    const users = scope === 'groups' ? null : await channel.searchUsers(value, { signal: requestSignal });
    const groups = scope === 'users' ? null : await channel.searchGroups(value, { signal: requestSignal });
    if (users && (!Array.isArray(users.users) || typeof users.hasMore !== 'boolean')) {
      throw new TypeError('Invalid Ecpan user search response');
    }
    if (groups && (!Array.isArray(groups.groups) || typeof groups.hasMore !== 'boolean')) {
      throw new TypeError('Invalid Ecpan group search response');
    }
    const contacts = [
      ...(users?.users ?? []).map((user) => {
        const userId = cleanId(user?.uid);
        if (!userId) throw new TypeError('Contact search response contains an invalid user id');
        return { ...describeSearchHit(user), userId, kind: 'user' };
      }),
      ...(groups?.groups ?? []).map(describeGroupHit).filter((group) => group.userId),
    ];
    const hasMore = users?.hasMore === true || groups?.hasMore === true;
    if (hasMore && contacts.length > 0) {
      this.#logger.warn?.('[ecpan-provider] contact search is truncated; refine the query');
    }
    return { contacts, complete: !hasMore, hasMore };
  }

  sendMessage({ target, text = '', attachments = [], requestId, signal } = {}) {
    const destination = normalizeTarget(target);
    if (!Array.isArray(attachments)) throw providerError('bad-request', 'Ecpan attachments must be an array');
    if (attachments.length > ECPAN_OUTBOUND_LIMITS.maxAttachments) {
      const error = providerError('ecpan-attachment-count-exceeded', '一次最多发送 8 个附件。');
      error.published = 'no';
      error.uncertain = false;
      throw error;
    }
    if (typeof text !== 'string' || text.length > 64_000 || (!text.trim() && attachments.length === 0)) {
      throw providerError('bad-request', 'Ecpan text must be at most 64000 characters and text or an attachment is required');
    }
    const suppliedRequestId = normalizeRequestId(requestId);
    this.#readyChannel();
    const receiptId = randomUUID();
    const context = {
      receiptId,
      requestId: suppliedRequestId ?? receiptId,
      chatId: destination.chatId,
      startedAt: new Date(this.#clock.now()).toISOString(),
      clock: this.#clock,
      media: attachments.length > 0,
      textIds: [],
      attachmentReceipts: [],
    };
    const previous = this.#outbound.get(destination.chatId) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(() => this.#performSend({
      destination, text, attachments, context, signal,
    }));
    let tracked;
    const cleanup = () => {
      this.#activeTasks.delete(tracked);
      if (this.#outbound.get(destination.chatId) === tracked) this.#outbound.delete(destination.chatId);
    };
    tracked = operation.then((value) => { cleanup(); return value; }, (error) => { cleanup(); throw error; });
    this.#outbound.set(destination.chatId, tracked);
    this.#activeTasks.add(tracked);
    return tracked;
  }

  async #performSend({ destination, text, attachments, context, signal }) {
    const providerMessageIds = [];
    try {
      const deliver = async files => {
        const chunks = text.trim() ? splitText(text) : [];
        if (chunks.length === 0 && files.length > 0) {
          const channel = this.#readyChannel();
          const requestSignal = combinedSignal(signal, this.#abortController?.signal);
          await readChannelIdentity(channel, this.#expectedAccountId, requestSignal);
          if (typeof channel.findSession !== 'function') {
            throw providerError('capability-unavailable', '云空间渠道无法确认附件目标会话。');
          }
          try {
            await channel.findSession(destination.chatId, { signal: requestSignal });
          } catch (error) {
            if (error?.code === 'ecpan-session-not-found' && destination.allowNewSession
              && destination.chatId.startsWith('u')) {
              const required = providerError(
                'ecpan-first-session-text-required',
                '首次联系人发送附件必须同时提供文本，以沿用既有首次会话安全确认。',
              );
              required.published = 'no';
              required.uncertain = false;
              throw required;
            }
            throw error;
          }
        }
        for (const chunk of chunks) {
          const channel = this.#readyChannel();
          const requestSignal = combinedSignal(signal, this.#abortController?.signal);
          await readChannelIdentity(channel, this.#expectedAccountId, requestSignal);
          const result = await channel.sendText({
            chatId: destination.chatId,
            text: chunk,
            ...(destination.name ? { name: destination.name } : {}),
            ...(destination.allowNewSession ? { allowNewSession: true } : {}),
            signal: requestSignal,
          });
          const ids = providerIds(result);
          if (result?.verifiedInHistory !== true || ids.length === 0) {
            const error = providerError(
              'ecpan-send-unconfirmed',
              '云空间已尝试发送，但历史记录未确认结果；请核对聊天，不要自动重试。',
            );
            error.uncertain = true;
            throw error;
          }
          for (const id of ids) {
            if (!providerMessageIds.includes(id)) providerMessageIds.push(id);
            if (!context.textIds.includes(id)) context.textIds.push(id);
          }
        }
        for (const file of files) {
          const channel = this.#readyChannel();
          const requestSignal = combinedSignal(signal, this.#abortController?.signal);
          await readChannelIdentity(channel, this.#expectedAccountId, requestSignal);
          const method = file.kind === 'image' ? 'sendImage' : 'sendFile';
          if (typeof channel[method] !== 'function') {
            throw providerError('capability-unavailable', `云空间渠道不支持发送${file.kind === 'image' ? '图片' : '文件'}。`);
          }
          const result = await channel[method]({
            chatId: destination.chatId,
            filePath: file.path,
            fileName: file.fileName,
            ...(file.kind === 'file' ? { mimeType: file.mediaType } : {}),
            size: file.size,
            signal: requestSignal,
          });
          const ids = providerIds(result);
          if (result?.verifiedInHistory !== true || ids.length === 0) {
            const error = providerError(
              'ecpan-send-unconfirmed',
              '云空间附件已尝试发送，但历史记录未确认结果；请核对聊天，不要自动重试。',
            );
            error.uncertain = true;
            throw error;
          }
          for (const id of ids) if (!providerMessageIds.includes(id)) providerMessageIds.push(id);
          context.attachmentReceipts.push({
            kind: file.kind,
            fileName: file.fileName,
            mediaType: file.mediaType,
            size: file.size,
            sha256: file.sha256,
            messageId: ids.at(-1),
            providerMessageIds: ids,
            verifiedInHistory: true,
          });
        }
        return sendReceipt(context, 'sent', providerMessageIds);
      };
      if (attachments.length === 0) return await deliver([]);
      return await withEcpanOutboundAttachments(attachments, deliver, {
        directory: this.#outboundDirectory,
        ...(this.#outboundCleanup ? { cleanup: this.#outboundCleanup } : {}),
      });
    } catch (error) {
      const uncertain = error?.uncertain === true || error?.code === 'ecpan-send-unconfirmed'
        || error?.published === 'unknown';
      // A confirmed text chunk or attachment remains confirmed even when a
      // later dispatch fails or its outcome cannot be established. `partial`
      // therefore takes precedence over `unknown`; collapsing it to `unknown`
      // would discard the publication prefix that callers must inspect.
      const partial = context.textIds.length > 0 || context.attachmentReceipts.length > 0;
      const outcome = partial ? 'partial' : uncertain ? 'unknown' : 'failed';
      error.published = uncertain || partial ? 'unknown' : 'no';
      error.uncertain = uncertain;
      error.partial = partial;
      error.receipt = sendReceipt(context, outcome, providerMessageIds, error);
      if (error.cleanupPending === true) error.receipt.cleanupPending = true;
      throw error;
    }
  }

  close() {
    if (this.#closePromise) return this.#closePromise;
    this.#stopped = true;
    const starting = this.#startPromise;
    this.#startPromise = null;
    if (this.#heartbeatTimer !== null) this.#clock.clearTimeout(this.#heartbeatTimer);
    this.#heartbeatTimer = null;
    this.#abortController?.abort(abortError());
    const unsubscribe = this.#unsubscribe;
    this.#unsubscribe = null;
    const heartbeat = this.#heartbeat;
    const channel = this.#channel;
    const operation = (async () => {
      try { await unsubscribe?.(); } catch (error) {
        this.#logger.warn?.('[ecpan-provider] failed to remove message subscription:', error?.message ?? error);
      }
      await Promise.allSettled([
        ...(starting ? [starting] : []),
        ...(heartbeat ? [heartbeat] : []),
        ...this.#activeTasks,
        ...this.#cursorWrites,
      ]);
      await Promise.allSettled([...this.#activeTasks, ...this.#cursorWrites]);
      this.#syncs.clear();
      this.#syncAgain.clear();
      this.#activeTasks.clear();
      this.#cursorWrites.clear();
      this.#outbound.clear();
      this.#conversations.clear();
      this.#channel = null;
      this.#media = null;
      this.#identityValue = null;
      this.#abortController = null;
      try { await channel?.close(); } catch (error) {
        this.#logger.warn?.('[ecpan-provider] failed to close channel:', error?.message ?? error);
      }
      this.#statusValue.ready = false;
      this.#statusValue.connectionState = 'idle';
      this.#emitStatus();
      return this.status();
    })();
    this.#closePromise = operation;
    return operation;
  }
}

export function createEcpanProvider(options) {
  return new EcpanProvider(options);
}

export async function inspectEcpanLocalAccount(options = {}) {
  const expectedAccountId = cleanId(options.expectedAccountId);
  const factory = options.channelFactory ?? options.createChannel ?? defaultChannelFactory;
  if (typeof factory !== 'function') throw new TypeError('Ecpan channelFactory must be a function');
  const channel = await factory({
    origin: normalizeEcpanCdpOrigin(options.origin ?? ECPAN_CDP_DEFAULT_ORIGIN),
    logger: options.logger ?? console,
    ...Object.fromEntries(['fetchImpl', 'createWebSocket', 'timeoutMs']
      .flatMap((key) => options[key] === undefined ? [] : [[key, options[key]]])),
    signal: options.signal,
  });
  try {
    assertChannel(channel);
    return await readChannelIdentity(channel, expectedAccountId, options.signal);
  } finally {
    await channel.close();
  }
}
