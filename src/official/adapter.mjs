import { createHash } from 'node:crypto';
import {
  Adapter,
  createResourceFetcher,
  h,
  normalize,
  PartialSendError,
  PlatformError,
  ResourceTimeoutError,
  ResourceTooLargeError,
  Status,
} from '@deepseek-ai/cordis-plugin-im-core';
import { ECPAN_MEDIA_LIMITS } from '../provider/ecpan-media.mjs';
import { ECPAN_OUTBOUND_LIMITS } from '../provider/ecpan-outbound.mjs';
import {
  assertEcpanAppId,
  normalizeEcpanIdentity,
  parseEcpanSecret,
} from './identity.mjs';
import { ECPAN_OPTION_KEYS, resolveEcpanOptions } from './options.mjs';
import { createEcpanTextMode } from './text-mode.mjs';
import { ecpanInboundMediaRegistry } from './media.mjs';
import { openOfficialCursorStore } from './cursor-store.mjs';
import { ecpanProviderRegistry } from './provider-registry.mjs';
import { describeError, logDiagnostic } from './diagnostics.mjs';

const UNSUPPORTED_MEDIA_TAGS = new Set(['audio', 'video']);
const ERROR_KINDS = new Set(['retryable', 'rate-limit', 'limit', 'permission', 'not-found', 'invalid', 'fatal']);
const PRE_SEND_ERROR_CODES = new Set([
  'capability-unavailable', 'invalid-target', 'bad-request', 'invalid-content',
  'ecpan-session-disabled', 'ecpan-send-handler-invalid', 'ecpan-session-not-found',
  'ecpan-first-session-text-required', 'ecpan-seq-unavailable', 'ecpan-send-failed',
  'ecpan-image-upload-failed', 'ecpan-file-send-failed', 'ecpan-outbound-unavailable',
  'ecpan-outbound-path-invalid', 'ecpan-attachment-invalid', 'ecpan-attachment-name-invalid',
  'ecpan-attachment-type-invalid', 'ecpan-attachment-type-not-allowed',
  'ecpan-attachment-type-mismatch', 'ecpan-attachment-content-invalid',
  'ecpan-attachment-content-mismatch', 'ecpan-attachment-too-large',
  'ecpan-attachment-count-exceeded', 'ecpan-attachment-total-too-large',
]);
const ATTACHMENT_LIMIT_CODES = new Set([
  'ecpan-attachment-too-large', 'ecpan-attachment-count-exceeded', 'ecpan-attachment-total-too-large',
]);
const ATTACHMENT_INVALID_CODES = new Set([
  'ecpan-attachment-invalid', 'ecpan-attachment-name-invalid', 'ecpan-attachment-type-invalid',
  'ecpan-attachment-type-not-allowed', 'ecpan-attachment-type-mismatch',
  'ecpan-attachment-content-invalid', 'ecpan-attachment-content-mismatch',
  'ecpan-outbound-path-invalid',
]);
const RESOURCE_FETCH_TIMEOUT_MS = 120_000;

function messageOf(error) {
  return typeof error?.message === 'string' ? error.message : String(error);
}

function codeOf(error) {
  return typeof error?.code === 'string' || typeof error?.code === 'number' ? error.code : undefined;
}

export function capabilityUnavailable(capability) {
  return new PlatformError('invalid', `Ecpan ${capability} is unavailable.`, {
    code: 'capability-unavailable',
    published: 'no',
  });
}

function preSendError(message, code = 'invalid-target') {
  return new PlatformError('invalid', message, { code, published: 'no' });
}

function normalizeAdapterConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('EcpanAdapter requires an adapter configuration object.');
  }
  const allowed = new Set(['appId', 'secret', ...ECPAN_OPTION_KEYS]);
  const unknown = Object.keys(config).find(key => !allowed.has(key));
  if (unknown) throw new TypeError(`Unknown Ecpan adapter configuration field "${unknown}".`);
  if (typeof config.appId !== 'string' || !config.appId) throw new TypeError('EcpanAdapter requires appId.');
  const credential = parseEcpanSecret(config.secret);
  const options = resolveEcpanOptions(Object.fromEntries(
    ECPAN_OPTION_KEYS.filter(key => config[key] !== undefined).map(key => [key, config[key]]),
  ));
  assertEcpanAppId(config.appId, options.origin, credential.accountId);
  return { appId: config.appId, credential, options };
}

function cleanId(value) {
  if (Number.isSafeInteger(value)) return String(value);
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function validPublishedId(value) {
  const id = cleanId(value);
  return id && id !== '0' && !id.startsWith('-') ? id : null;
}

function receiptTime(receipt, key, fallback) {
  const value = Date.parse(receipt?.[key]);
  return Number.isFinite(value) ? value : fallback;
}

function confirmedReceiptParts(receipt, fallbackKind) {
  const parts = [];
  const seen = new Set();
  const time = receiptTime(receipt, 'completedAt', Date.now());
  const add = (id, kind, raw) => {
    const valid = validPublishedId(id);
    if (!valid || seen.has(valid)) return;
    seen.add(valid);
    parts.push({ id: valid, kind, time, raw });
  };
  if (receipt?.text && typeof receipt.text === 'object') {
    const ids = Array.isArray(receipt.text.providerMessageIds) ? receipt.text.providerMessageIds : [];
    for (const id of ids) add(id, 'text', receipt.text);
  }
  if (Array.isArray(receipt?.attachments)) {
    for (const attachment of receipt.attachments) {
      if (attachment?.verifiedInHistory !== true) continue;
      const ids = Array.isArray(attachment.providerMessageIds) ? attachment.providerMessageIds : [];
      for (const id of ids) add(id, attachment.kind === 'image' ? 'image' : 'file', attachment);
    }
  }
  // Keep confirmed ids from older/provider-minimal receipts too. Rich media
  // receipts above merely provide a more precise kind for each platform part.
  const ids = Array.isArray(receipt?.providerMessageIds) ? receipt.providerMessageIds : [];
  for (const id of ids) add(id, fallbackKind, receipt);
  if (!parts.length) add(receipt?.messageId, fallbackKind, receipt);
  return parts;
}

function returnedReceiptError(receipt) {
  const detail = receipt?.error;
  const error = new Error(messageOf(detail ?? 'Ecpan send was only partially confirmed.'), {
    cause: detail,
  });
  error.code = codeOf(detail) ?? 'ecpan-send-unconfirmed';
  error.receipt = receipt;
  error.partial = true;
  error.published = 'unknown';
  return error;
}

function mediaName(descriptor, kind) {
  return typeof descriptor?.name === 'string' && descriptor.name.trim()
    ? descriptor.name.trim()
    : `unnamed ${kind}`;
}

function unavailableMedia(descriptor, kind) {
  const reason = typeof descriptor?.unavailableReason === 'string'
    ? descriptor.unavailableReason
    : typeof descriptor?.load === 'function' ? 'internal-route-unavailable' : 'download-unavailable';
  return `[Ecpan ${kind} unavailable: ${reason}; ${mediaName(descriptor, kind)}]`;
}

function inboundContent(message, text, bot) {
  const images = Array.isArray(message.images) ? message.images : [];
  const files = Array.isArray(message.files) ? message.files : [];
  const mediaOnly = message.plainText === false && (images.length > 0 || files.length > 0);
  const parts = text && !mediaOnly ? [text] : [];
  const registry = ecpanInboundMediaRegistry(bot);
  for (const [kind, descriptors] of [['image', images], ['file', files]]) {
    for (const [index, descriptor] of descriptors.entries()) {
      if (descriptor?.unavailableReason || typeof descriptor?.load !== 'function' || !registry) {
        parts.push(unavailableMedia(descriptor, kind));
        continue;
      }
      const src = registry.add(message, descriptor, kind, index);
      const name = mediaName(descriptor, kind);
      parts.push(kind === 'image'
        ? h('img', { src, alt: name })
        : h('file', {
          src,
          name,
          ...Number.isSafeInteger(descriptor.size) && descriptor.size > 0 ? { size: descriptor.size } : {},
        }));
    }
  }
  if (!parts.length) parts.push(`[Ecpan non-text message: type ${String(message.providerMessageType ?? 'unknown')}]`);
  return normalize(parts);
}

/** Convert the provider boundary into the exact intake envelope used by official IM. */
export function normalizedMessageToInbound(message, selfId, bot = null) {
  if (message?.progressNotice === true) return null;
  const conversationId = cleanId(message?.conversationId);
  const senderId = cleanId(message?.senderId);
  const id = validPublishedId(message?.providerMessageId)
    ?? validPublishedId(message?.providerSeqId)
    ?? validPublishedId(message?.messageId);
  if (!conversationId || !senderId || !id) {
    throw new TypeError('Ecpan normalized message requires conversationId, senderId and a stable message id.');
  }
  const group = message.kind === 'group';
  if (!group && message.kind !== 'direct') throw new TypeError('Ecpan normalized message kind must be direct or group.');
  const text = typeof message.content === 'string'
    ? message.content
    : typeof message.originalContent === 'string' ? message.originalContent : '';
  const content = inboundContent(message, text, bot);
  const mentioned = group && (message.addressed === true
    || message.mentionKind === 'user' || message.mentionKind === 'name' || message.mentionKind === 'all');
  const selfMention = mentioned && message.mentionKind !== 'all'
    ? { id: selfId, isBot: true }
    : null;
  const sentAt = Number(message.sentAt);
  const time = Number.isFinite(sentAt) && sentAt > 0 ? sentAt : Date.now();
  const quoteTargetId = cleanId(message.quoteTargetId);
  const quoteSenderUserId = cleanId(message.quoteSenderUserId);
  const aliases = [...new Set([message.providerMessageId, message.providerSeqId]
    .map(validPublishedId)
    .filter(candidate => candidate && candidate !== id))];
  const sender = {
    id: senderId,
    ...typeof message.senderName === 'string' && message.senderName.trim()
      ? { name: message.senderName.trim() } : {},
    isBot: message.senderIsBot === true,
  };
  return {
    id,
    ...aliases.length ? { aliases } : {},
    chat: {
      id: conversationId,
      type: group ? 'group' : 'direct',
      ...typeof (message.chatName ?? message.groupName) === 'string' && (message.chatName ?? message.groupName).trim()
        ? { name: (message.chatName ?? message.groupName).trim() } : {},
    },
    sender,
    content,
    ...quoteTargetId ? {
      quote: {
        id: quoteTargetId,
        ...quoteSenderUserId ? { sender: { id: quoteSenderUserId } } : {},
      },
    } : {},
    mentions: {
      self: mentioned,
      all: group && message.mentionKind === 'all',
      users: selfMention ? [selfMention] : [],
    },
    time,
    referrer: {
      messageId: id,
      conversationId,
      ...quoteTargetId ? { quoteTargetId } : {},
    },
    raw: message,
  };
}

function assertSupportedContent(content) {
  const root = normalize(content);
  const stack = [root];
  let attachments = 0;
  while (stack.length) {
    const element = stack.pop();
    if (UNSUPPORTED_MEDIA_TAGS.has(element.type)) throw capabilityUnavailable(`${element.type} attachments`);
    if (element.type === 'img' || element.type === 'file') {
      attachments += 1;
      if (typeof element.attrs.src !== 'string' || !element.attrs.src.trim()) {
        throw preSendError(`Ecpan ${element.type} requires a non-empty src.`, 'invalid-content');
      }
    }
    stack.push(...element.children);
  }
  if (attachments > ECPAN_OUTBOUND_LIMITS.maxAttachments) {
    throw new PlatformError('limit', 'Ecpan accepts at most 8 attachments per send.', {
      code: 'ecpan-attachment-count-exceeded', published: 'no',
    });
  }
}

function defaultMediaName(ref, fetched, mediaType) {
  const supplied = ref.meta.name ?? fetched.name;
  if (ref.kind === 'file') return supplied ?? 'file';
  const extension = {
    'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif',
    'image/webp': '.webp', 'image/bmp': '.bmp',
  }[mediaType] ?? '.png';
  if (!supplied) return `image${extension}`;
  return /\.(?:png|jpe?g|gif|webp|bmp)$/iu.test(supplied) ? supplied : `${supplied}${extension}`;
}

function resourceLimitError(kind, maximum, cause) {
  return new PlatformError('limit', `Ecpan ${kind} exceeds the ${maximum}-byte limit or is empty.`, {
    code: 'ecpan-attachment-too-large', published: 'no', cause,
  });
}

/** Reject oversized inline encodings before core decodes them into memory. */
function assertInlineResourceBound(src, kind, maximum) {
  if (typeof src !== 'string') return;
  let payload;
  let base64 = false;
  if (src.startsWith('data:')) {
    const comma = src.indexOf(',');
    if (comma < 0) return;
    base64 = src.slice(5, comma).endsWith(';base64');
    payload = src.slice(comma + 1);
  } else {
    const match = /^base64:(?:\/\/)?([\s\S]*)$/u.exec(src);
    if (!match) return;
    payload = match[1];
    base64 = true;
  }
  // base64 uses four characters per three bytes. For plain data URLs, three
  // characters (%XX) are the least efficient encoding, so this is a safe
  // pre-decode upper-bound rejection; core still checks the decoded bytes.
  const encodedLimit = base64 ? 4 * Math.ceil(maximum / 3) : 3 * maximum;
  if (payload.length > encodedLimit) throw resourceLimitError(kind, maximum);
}

export class EcpanAdapter extends Adapter {
  modes = { text: createEcpanTextMode() };
  modeOrder = ['text'];
  provider = null;
  // The page channel the current provider connected. Captured in
  // `createProvider()` because the provider owns it privately, and published to
  // `ctx.ecpanClient` through the same registry entry as the provider: consumers
  // must share this exact session instead of opening a second CDP connection.
  channel = null;
  cursorStore = null;
  // Published provider of the `ecpanMessaging` service. The field is per
  // instance so tests can substitute their own registry, exactly like the
  // `createProvider`/`openCursorStore` seams above.
  providerRegistry = ecpanProviderRegistry;
  /** Withdrawal handle of this instance's registry entry; never keyed deletion. */
  providerRegistration = null;
  expectedAccountId;
  connectPromise = null;
  disconnectPromise = null;
  lifecycleGeneration = 0;
  closing = false;
  resourceFetchers = {};

  constructor(ctx, config) {
    const { appId, credential, options } = normalizeAdapterConfig(config);
    super(ctx, { appId, ...options }, { id: `ecpan:${appId}`, platform: 'ecpan', adapter: 'ecpan' });
    this.expectedAccountId = credential.accountId;
    // Eager creation ties replacement/HMR disposal to the adapter instance;
    // later Cordis proxy identities all resolve the same context + bot.id row.
    ecpanInboundMediaRegistry(this, { replace: true });
  }

  /** Isolated for tests: production always takes the provider through the contractual boundary. */
  async createProvider(options) {
    const { createEcpanProvider } = await import('../provider/index.mjs');
    return createEcpanProvider({
      ...options,
      // Capture the one channel this provider opens, so `ctx.ecpanClient` can
      // hand the same page session to other plugins. The factory is the
      // provider's documented seam; production behaviour is unchanged because
      // `openChannel()` is exactly the default factory.
      channelFactory: async (connectOptions) => {
        const channel = await this.openChannel(connectOptions);
        this.channel = channel;
        return channel;
      },
    });
  }

  /** Isolated for tests: the single page channel of this adapter's provider. */
  async openChannel(connectOptions) {
    const { EcpanChannel } = await import('../provider/ecpan-channel.mjs');
    return EcpanChannel.connect(connectOptions);
  }

  /** Isolated for tests: production storage always comes from the official DSH domain facility. */
  async openCursorStore() {
    return openOfficialCursorStore(this.ctx.get('storageDomain'), this.config.appId);
  }

  connect() {
    if (this.connectPromise) return this.connectPromise;
    if (!this.disconnectPromise && this.provider && this.status === Status.ONLINE) return Promise.resolve();
    const generation = ++this.lifecycleGeneration;
    const operation = (async () => {
      if (this.disconnectPromise) await this.disconnectPromise;
      if (generation !== this.lifecycleGeneration) return;
      if (this.provider && this.status === Status.ONLINE) return;
      await this.connectProvider(generation);
    })();
    this.connectPromise = operation;
    void operation.then(() => {
      if (this.connectPromise === operation) this.connectPromise = null;
    }, () => {
      if (this.connectPromise === operation) this.connectPromise = null;
    });
    return operation;
  }

  assertConnectionGeneration(generation) {
    if (generation !== this.lifecycleGeneration) {
      throw new DOMException('Ecpan adapter connection was superseded', 'AbortError');
    }
  }

  async connectProvider(generation) {
    this.closing = false;
    let cursorStore;
    let provider;
    logDiagnostic('adapter.connect.start', { id: this.id, generation });
    try {
      cursorStore = await this.openCursorStore();
      this.cursorStore = cursorStore;
      logDiagnostic('adapter.cursor-store.opened', { id: this.id });
      this.assertConnectionGeneration(generation);
      provider = await this.createProvider({
        expectedAccountId: this.expectedAccountId,
        origin: this.config.origin,
        baseline: this.config.baseline,
        heartbeatIntervalMs: this.config.heartbeatIntervalMs,
        historyPageSize: this.config.historyPageSize,
        maxHistoryPages: this.config.maxHistoryPages,
        maxHistoryMessages: this.config.maxHistoryMessages,
        logger: this.ctx.logger,
        cursorStore,
        onMessage: message => this.receiveNormalizedMessage(message),
        onStatus: status => this.providerStatus(status),
      });
      this.provider = provider;
      logDiagnostic('adapter.provider.created', { id: this.id });
      this.assertConnectionGeneration(generation);
      // startup backfill can call onMessage before start() resolves. Seed the
      // provisioned id first so group mentions and own-message intake filtering
      // never observe an empty bot.selfId; the verified identity replaces the
      // provisional user below, and every failure path clears it.
      this.selfId = this.expectedAccountId;
      this.user = { id: this.expectedAccountId, isBot: true };
      await provider.start();
      logDiagnostic('adapter.provider.started', { id: this.id });
      this.assertConnectionGeneration(generation);
      this.applyProviderIdentity(provider);
      // Publish only after identity is verified: a provider that failed the
      // account check must never be reachable through the registry. The getter
      // reads the live field, so a disconnect or replacement is reflected
      // immediately and a stale entry can never send on the old page.
      this.publishProvider();
      this.online();
      logDiagnostic('adapter.connect.published', { id: this.id, accountId: this.selfId });
    } catch (error) {
      logDiagnostic('adapter.connect.failed', { id: this.id, ...describeError(error) });
      if (provider) {
        this.withdrawProvider();
        await provider.close().catch(closeError => this.ctx.logger.warn('Ecpan provider cleanup failed', closeError));
      }
      if (provider && this.provider === provider) this.provider = null;
      if (provider) this.channel = null;
      if (cursorStore && this.cursorStore === cursorStore) this.cursorStore = null;
      if (cursorStore) {
        await cursorStore.close().catch(closeError => this.ctx.logger.warn('Ecpan cursor store cleanup failed', closeError));
      }
      this.selfId = '';
      this.user = undefined;
      throw error;
    }
  }

  /** Provider startup backfill is delivered before start() resolves, but after identity is known. */
  applyProviderIdentity(provider = this.provider) {
    if (!provider || provider !== this.provider) {
      throw new Error('Ecpan message delivery has no active provider identity.');
    }
    const identity = normalizeEcpanIdentity(provider.identity);
    if (identity.accountId !== this.expectedAccountId
      || (this.selfId && this.selfId !== identity.accountId)) {
      throw Object.assign(new Error('The connected Ecpan account differs from the provisioned account.'), {
        code: 'ecpan-identity-mismatch',
      });
    }
    this.selfId = identity.accountId;
    this.user = { id: identity.accountId, name: identity.displayName, isBot: true };
    return identity;
  }

  /** Offer the connected provider to `ecpanMessaging`; never connects one. */
  publishProvider() {
    this.withdrawProvider();
    if (!this.provider) return;
    // Keep the publication handle: withdrawing through the key alone would let a
    // disconnecting instance delete a successor that already re-published it
    // (HMR, a retry after a failed connect, or a same-appId second instance).
    this.providerRegistration = this.providerRegistry?.register?.(
      this.id,
      () => this.provider,
      // The channel is read lazily from the live field, so a disconnect is
      // reflected immediately instead of leaving a closed page session behind.
      () => this.channel,
    ) ?? null;
  }

  /** Withdraw exactly this instance's publication, never a successor's. */
  withdrawProvider() {
    const withdraw = this.providerRegistration;
    this.providerRegistration = null;
    if (typeof withdraw === 'function') withdraw();
  }

  providerStatus(status) {
    if (this.closing || !this.selfId || this.connectPromise) return;
    if (status?.ready === true) {
      this.online();
      return;
    }
    this.error = status?.lastError ?? undefined;
    this.status = Status.RECONNECT;
  }

  disconnect() {
    if (this.disconnectPromise) return this.disconnectPromise;
    this.lifecycleGeneration += 1;
    this.closing = true;
    logDiagnostic('adapter.disconnect.start', { id: this.id });
    const connecting = this.connectPromise;
    const operation = (async () => {
      try {
        if (connecting) await connecting.catch(() => {});
        const provider = this.provider;
        const cursorStore = this.cursorStore;
        this.provider = null;
        this.channel = null;
        this.cursorStore = null;
        // Withdraw before the drain: a message routed to this bot from now on
        // must fail as unavailable instead of racing the shutdown.
        this.withdrawProvider();
        let failure;
        try { await provider?.close(); } catch (error) { failure = error; }
        // Provider close is the drain barrier for every cursor write. Only
        // after it resolves may the adapter release its domain reference.
        try { await cursorStore?.close(); } catch (error) { failure ??= error; }
        if (failure) throw failure;
      } finally {
        this.selfId = '';
        this.user = undefined;
        this.offline();
        this.closing = false;
        logDiagnostic('adapter.disconnect.done', { id: this.id });
        if (this.disconnectPromise === operation) this.disconnectPromise = null;
      }
    })();
    this.disconnectPromise = operation;
    return operation;
  }

  async receiveNormalizedMessage(message) {
    this.applyProviderIdentity();
    const inbound = normalizedMessageToInbound(message, this.selfId, this);
    if (!inbound) return;
    await this.receive(this.session({
      type: 'message',
      id: inbound.id,
      timestamp: inbound.time,
      message: inbound,
      raw: message,
    }));
  }

  resourceScope(target, kind) {
    if (!['image', 'file'].includes(kind)) throw capabilityUnavailable(`${kind} resources`);
    return target.chat.id;
  }

  async upload(ref, scope, ctx) {
    if (!['image', 'file'].includes(ref.kind)) throw capabilityUnavailable(`${ref.kind} attachments`);
    if (scope !== ctx.target.chat.id) throw preSendError('Ecpan resource scope differs from its target chat.');
    const maximum = ref.kind === 'image'
      ? ECPAN_MEDIA_LIMITS.maxInlineImageBytes
      : ECPAN_MEDIA_LIMITS.maxFileBytes;
    ctx.signal.throwIfAborted();
    assertInlineResourceBound(ref.src, ref.kind, maximum);
    this.resourceFetchers[ref.kind] ??= createResourceFetcher(this.ctx, {
      maxBytes: maximum,
      timeout: RESOURCE_FETCH_TIMEOUT_MS,
      redirect: 'error',
    });
    let fetched;
    try {
      fetched = await this.resourceFetchers[ref.kind](ref.src, ctx.signal);
    } catch (error) {
      if (error instanceof ResourceTooLargeError) throw resourceLimitError(ref.kind, maximum, error);
      if (error instanceof ResourceTimeoutError) {
        throw new PlatformError('retryable', `Ecpan ${ref.kind} fetch exceeded ${RESOURCE_FETCH_TIMEOUT_MS}ms.`, {
          code: 'ecpan-resource-timeout', published: 'no', cause: error,
        });
      }
      throw error;
    }
    ctx.signal.throwIfAborted();
    const data = Buffer.from(fetched.data);
    if (data.length < 1 || data.length > maximum) {
      throw resourceLimitError(ref.kind, maximum);
    }
    const mediaType = String(ref.meta.mime ?? fetched.mime
      ?? (ref.kind === 'image' ? 'image/png' : 'application/octet-stream'))
      .split(';', 1)[0].trim().toLowerCase();
    const fileName = defaultMediaName(ref, fetched, mediaType);
    const sha256 = createHash('sha256').update(data).digest('hex');
    return {
      key: `ecpan:${ref.kind}:${sha256}`,
      extra: {
        fileName,
        mediaType,
        contentBase64: data.toString('base64'),
        size: data.length,
      },
    };
  }

  idempotentSend() {
    return false;
  }

  async send(target, content, options = {}) {
    assertSupportedContent(content);
    return super.send(target, content, options);
  }

  async render(target, content, options = {}) {
    assertSupportedContent(content);
    return super.render(target, content, options);
  }

  async edit() {
    throw capabilityUnavailable('message editing');
  }

  async delete() {
    throw capabilityUnavailable('message withdrawal');
  }

  stream() {
    throw capabilityUnavailable('streaming updates');
  }

  async createReaction() {
    throw capabilityUnavailable('reactions');
  }

  async deleteReaction() {
    throw capabilityUnavailable('reactions');
  }

  async sendPayload(payload, target, ctx) {
    const provider = this.provider;
    if (!provider) throw preSendError('Ecpan provider is not connected.', 'provider-not-connected');
    if (ctx.options.signal?.aborted) {
      throw preSendError('Ecpan send was aborted before dispatch.', 'send-aborted');
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || Object.keys(payload).some(key => !['text', 'quote', 'attachments'].includes(key))
      || typeof payload.text !== 'string' || payload.text.length > 64_000
      || !Array.isArray(payload.attachments)
      || payload.attachments.length > ECPAN_OUTBOUND_LIMITS.maxAttachments
      || (!payload.text.trim() && payload.attachments.length === 0)
      || payload.attachments.some(file => !file || typeof file !== 'object' || Array.isArray(file)
        || !['image', 'file'].includes(file.kind)
        || typeof file.fileName !== 'string' || typeof file.mediaType !== 'string'
        || typeof file.contentBase64 !== 'string')) {
      throw preSendError('Ecpan payload must contain text and/or valid prepared image/file attachments.', 'invalid-content');
    }
    // Phase 1 deliberately lowers a quote envelope to an ordinary text message.
    // Native quoted replies are phase 2; dropping this metadata is preferable to
    // failing every renderer-produced reply, and no provider quote is fabricated.
    if (!target?.chat || !['direct', 'group'].includes(target.chat.type)
      || typeof target.chat.id !== 'string' || !target.chat.id.trim()) {
      throw preSendError('Ecpan target must identify a direct or group chat.');
    }
    if (target.thread !== undefined) throw capabilityUnavailable('threads');
    if (target.chat.type === 'direct' && !target.chat.id.startsWith('u')) {
      throw preSendError('An Ecpan direct chat id must start with u.');
    }
    if (target.chat.type === 'group' && !target.chat.id.startsWith('g')) {
      throw preSendError('An Ecpan group chat id must start with g.');
    }
    const request = {
      target: {
        chatId: target.chat.id,
        ...typeof target.chat.name === 'string' && target.chat.name.trim()
          ? { name: target.chat.name.trim() } : {},
      },
      text: payload.text,
      ...payload.attachments.length > 0 ? { attachments: payload.attachments } : {},
      ...typeof ctx.options.idempotencyKey === 'string' && ctx.options.idempotencyKey
        ? { requestId: ctx.options.idempotencyKey } : {},
      ...ctx.options.signal ? { signal: ctx.options.signal } : {},
    };
    let result;
    try {
      result = await provider.sendMessage(request);
    } catch (error) {
      if (error?.receipt?.outcome !== 'partial') throw error;
      throw this.partialSendError(target, payload, error.receipt, error);
    }
    const outcome = result?.outcome;
    if (outcome === 'partial') {
      throw this.partialSendError(target, payload, result, returnedReceiptError(result));
    }
    if (outcome === 'unknown') {
      throw new PlatformError('retryable', 'Ecpan did not confirm the send outcome; do not retry automatically.', {
        code: 'ecpan-send-unconfirmed', published: 'unknown', cause: result?.error,
      });
    }
    if (outcome === 'failed' || result?.sent === false || result?.deliveryOutcome === 'failed') {
      throw new PlatformError('fatal', messageOf(result?.error ?? 'Ecpan rejected the text message.'), {
        code: codeOf(result?.error) ?? 'ecpan-send-failed', published: 'no', cause: result?.error,
      });
    }
    if (result?.deliveryOutcome === 'unknown' || result?.verifiedInHistory === false) {
      throw new PlatformError('retryable', 'Ecpan sent no verifiable receipt; do not retry automatically.', {
        code: 'ecpan-send-unconfirmed', published: 'unknown',
      });
    }
    const providerIds = Array.isArray(result?.providerMessageIds) ? result.providerMessageIds : [];
    const id = validPublishedId(result?.messageId) ?? providerIds.map(validPublishedId).find(Boolean);
    if (!id) {
      throw new PlatformError('retryable', 'Ecpan returned no confirmed platform message id; do not retry automatically.', {
        code: 'ecpan-send-unconfirmed', published: 'unknown',
      });
    }
    const time = Number(result?.sentAt);
    return {
      id,
      kind: payload.attachments.length > 0 ? 'media' : 'text',
      time: Number.isFinite(time) && time > 0 ? time : Date.now(),
      aliases: [...new Set(providerIds.map(validPublishedId).filter(candidate => candidate && candidate !== id))],
      raw: result,
    };
  }

  partialSendError(target, payload, receipt, error) {
    const parts = confirmedReceiptParts(receipt, payload.attachments.length > 0 ? 'media' : 'text');
    if (!parts.length) throw error;
    const cause = this.classify(error);
    cause.receipt = receipt;
    cause.partial = true;
    const partial = new PartialSendError({
      bot: this.id,
      target,
      mode: 'text',
      parts,
      createdAt: receiptTime(receipt, 'startedAt', Date.now()),
      edits: 0,
      // The adapter receives serialized payloads, not the core's render tree.
      // An empty tree is the same honest stand-in used by Bot.asHandle().
      content: normalize([]),
      state: { receipt },
    }, cause);
    partial.receipt = receipt;
    partial.partial = true;
    partial.published = 'unknown';
    return partial;
  }

  readChat(chat) {
    if (!chat || !['direct', 'group'].includes(chat.type)
      || typeof chat.id !== 'string' || !chat.id.trim()
      || (chat.type === 'direct' && !chat.id.startsWith('u'))
      || (chat.type === 'group' && !chat.id.startsWith('g'))) {
      throw new PlatformError('invalid', 'Ecpan history requires a direct u... or group g... chat.', {
        code: 'invalid-target', published: 'no',
      });
    }
    return { id: chat.id.trim(), type: chat.type, ...chat.name ? { name: chat.name } : {} };
  }

  checkedInbound(message, chat) {
    const inbound = normalizedMessageToInbound(message, this.selfId, this);
    if (!inbound || inbound.chat.id !== chat.id || inbound.chat.type !== chat.type) {
      throw new PlatformError('permission', 'Ecpan returned a message outside the requested chat.', {
        code: 'ecpan-history-chat-mismatch', published: 'no',
      });
    }
    return inbound;
  }

  async getMessage(chat, id) {
    const target = this.readChat(chat);
    if (!this.provider || typeof this.provider.readMessage !== 'function') {
      throw capabilityUnavailable('single-message history');
    }
    const message = await this.provider.readMessage({ chatId: target.id, messageId: id });
    return this.checkedInbound(message, target);
  }

  async getMessageList(chat, cursor, limit) {
    const target = this.readChat(chat);
    if (!this.provider || typeof this.provider.readHistory !== 'function') {
      throw capabilityUnavailable('message history');
    }
    const page = await this.provider.readHistory({
      chatId: target.id,
      ...cursor ? { cursor } : {},
      ...limit === undefined ? {} : { limit },
      direction: 'backward',
    });
    const data = [];
    for (const message of page.messages ?? []) {
      if (message.progressNotice === true) continue;
      data.push(this.checkedInbound(message, target));
    }
    return { data, ...page.next ? { next: page.next } : {} };
  }

  async members() {
    throw capabilityUnavailable('chat member listing (no native member-list API is available)');
  }

  classify(error) {
    if (PlatformError.is(error)) return error;
    // Bot.withRetry() must rethrow this as-is. Classifying the wrapper as a
    // generic PlatformError would erase its confirmed handle and could turn a
    // partial publication into an uncertain, apparently unsent operation.
    if (error instanceof PartialSendError) return error;
    const code = codeOf(error);
    const unknown = error?.published === 'unknown' || error?.uncertain === true
      || code === 'ecpan-send-unconfirmed' || code === 'send-result-unknown';
    const published = unknown ? 'unknown' : error?.published === 'no' ? 'no'
      : PRE_SEND_ERROR_CODES.has(code) ? 'no' : 'unknown';
    let kind = ERROR_KINDS.has(error?.kind) ? error.kind : 'retryable';
    if (code === 'capability-unavailable' || ['invalid-target', 'bad-request', 'invalid-content',
      'ecpan-first-session-text-required'].includes(code) || ATTACHMENT_INVALID_CODES.has(code)) kind = 'invalid';
    else if (ATTACHMENT_LIMIT_CODES.has(code)) kind = 'limit';
    else if (['ecpan-session-disabled', 'ecpan-send-handler-invalid'].includes(code)) kind = 'permission';
    else if (['ecpan-session-not-found', 'ecpan-message-not-found'].includes(code)) kind = 'not-found';
    else if (['ecpan-send-failed', 'ecpan-image-upload-failed', 'ecpan-file-send-failed',
      'ecpan-outbound-unavailable'].includes(code)) kind = 'fatal';
    else if (error?.rateLimit === true || code === 'rate-limit') kind = 'rate-limit';
    return new PlatformError(kind, messageOf(error), {
      ...code === undefined ? {} : { code },
      ...Number.isFinite(error?.retryAfterMs) ? { retryAfterMs: error.retryAfterMs } : {},
      published,
      cause: error,
    });
  }
}

export default EcpanAdapter;
