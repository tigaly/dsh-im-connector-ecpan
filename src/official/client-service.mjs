/**
 * `ctx.ecpanClient` — the one Ecpan connection, shared with other plugins.
 *
 * Two facts shape this file.
 *
 * - **One CDP connection per process is a hard constraint** (`docs/MIGRATION.md`
 *   §2). The service therefore only ever *reads* what the official adapter
 *   already published: the live provider in the provider registry and, next to
 *   it, the page channel that provider owns. It never constructs a channel,
 *   never calls `start()`, and reports `null`/`[]` instead of connecting when a
 *   bot is not connected — the legacy `ecpan-runtime.mjs` used to open its own
 *   CDP client for exactly these methods, which is what this service replaces.
 * - **The raw channel is a lifecycle owner.** It installs the page binding,
 *   holds the listener set, and `close()` tears down the CDP connection. Handing
 *   it out would let any consumer kill the official IM path, silently re-bind
 *   the page or double-subscribe it. Consumers therefore get a restricted proxy:
 *   fourteen whitelisted read/send methods, an explicit `ecpan-client-forbidden`
 *   failure for the lifecycle surface, and `undefined` for everything else.
 *
 * `subscribe()` is a local fan-out on top of the channel's single listener: one
 * consumer's unsubscribe removes only its own listener, and the page keeps
 * exactly one binding no matter how many consumers subscribe.
 *
 * Nothing here is async by accident. `list`/`get`/`status` are synchronous reads
 * of live state, and `subscribe` returns its cancel function synchronously; the
 * channel subscription itself is installed on the next microtask because
 * `channel.onMessage()` is asynchronous.
 */

export const ECPAN_CLIENT_CONTRACT_VERSION = 1;

const BOT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;

/**
 * The channel surface a consumer may call.
 *
 * This is the method set the legacy runtime actually used, minus everything that
 * owns a connection, a subscription or the page slot:
 *
 * - mail: `findSession`, `getSessionList`, `getMessageList`, `sendText`,
 *   `sendImage`, `sendFile`;
 * - directory: `searchUsers`, `searchGroups`, `userInfo`, `groupInfo`;
 * - identity and health: `readIdentity`, `isSupported`;
 * - resources: `readPageResource`, `downloadFile`.
 *
 * The last four were added so a migrated legacy consumer keeps byte-identical
 * behaviour instead of degrading silently: `isSupported()` is its own fail-closed
 * health check (guarded by `typeof`, so an undefined member would silently skip
 * the check), and the three resource/directory reads are the only way it can load
 * an attachment body or resolve a group. All four are plain reads against the
 * already-connected page: none of them connects, subscribes, binds or tears down.
 */
export const ECPAN_CLIENT_CHANNEL_METHODS = Object.freeze([
  'findSession',
  'getSessionList',
  'getMessageList',
  'sendText',
  'sendImage',
  'sendFile',
  'searchUsers',
  'searchGroups',
  'userInfo',
  'groupInfo',
  'readIdentity',
  'isSupported',
  'readPageResource',
  'downloadFile',
]);

/**
 * Members that must fail loudly instead of reading as `undefined`.
 *
 * `connect`/`start`/`stop`/`close` are the connection lifetime, `onMessage` is
 * the shared page subscription (use `subscribe()`), and `addBinding` is the page
 * binding itself: silently missing them would look like a supported call that
 * did nothing, which is the one failure mode `docs/CONTRACT.md` forbids.
 */
const CHANNEL_LIFECYCLE_MEMBERS = Object.freeze([
  'connect', 'start', 'stop', 'close', 'onMessage', 'addBinding',
]);

/** Provider members a consumer may call: reads only, no second send path. */
export const ECPAN_CLIENT_PROVIDER_METHODS = Object.freeze([
  'listConversations',
  'readHistory',
  'readMessage',
  'searchContacts',
]);

const PROVIDER_LIFECYCLE_MEMBERS = Object.freeze(['start', 'close', 'onMessage', 'sendMessage']);

function clientError(code, message, extras) {
  const error = new Error(message);
  error.code = code;
  if (extras) Object.assign(error, extras);
  return error;
}

function forbiddenMember(property, reason) {
  return clientError(
    'ecpan-client-forbidden',
    `The Ecpan client handle does not expose "${property}"${reason ? `: ${reason}` : ''}.`,
    { member: property },
  );
}

/**
 * One read-only facade over a live object.
 *
 * The proxy deliberately keeps the lifecycle names callable-but-throwing: a
 * consumer probing `typeof handle.close === 'function'` then calling it gets
 * `ecpan-client-forbidden` instead of a `TypeError` or, worse, a real teardown.
 * Everything outside the whitelist reads as `undefined` so capability checks
 * degrade to "not available" instead of accidental success.
 */
function restrictedFacade({ source, methods, lifecycle, getters = {} }) {
  const forwarded = new Map();
  for (const name of methods) {
    if (typeof source?.[name] === 'function') {
      forwarded.set(name, (...args) => source[name](...args));
    }
  }
  const owned = new Set(Object.keys(getters));
  const readable = (property) => typeof property === 'string'
    && (owned.has(property) || forwarded.has(property));
  return new Proxy(Object.create(null), {
    get(_target, property) {
      if (typeof property !== 'string') return undefined;
      if (owned.has(property)) return getters[property]();
      if (forwarded.has(property)) return forwarded.get(property);
      if (lifecycle.has(property)) {
        return () => { throw forbiddenMember(property); };
      }
      return undefined;
    },
    has(_target, property) {
      return readable(property);
    },
    set(_target, property) {
      throw forbiddenMember(String(property), 'the Ecpan client handle is read-only');
    },
    defineProperty(_target, property) {
      throw forbiddenMember(String(property), 'the Ecpan client handle is read-only');
    },
    deleteProperty(_target, property) {
      throw forbiddenMember(String(property), 'the Ecpan client handle is read-only');
    },
    ownKeys() {
      return [...owned, ...forwarded.keys()];
    },
    getOwnPropertyDescriptor(_target, property) {
      if (!readable(property)) return undefined;
      const value = owned.has(property) ? getters[property]() : forwarded.get(property);
      return { value, writable: false, enumerable: true, configurable: true };
    },
  });
}

/** The verified identity of the connected provider, never a fabricated one. */
function identityOf(provider) {
  try {
    const identity = provider?.identity ?? null;
    return identity && typeof identity === 'object' ? { ...identity } : null;
  } catch {
    return null;
  }
}

/**
 * A stable projection of `provider.status()`.
 *
 * `status()` is the provider's own operational report; the service never invents
 * readiness. A throwing status getter (a provider already tearing down) reads as
 * "not ready" rather than propagating into a caller's send loop.
 */
function statusOf(provider) {
  let status = null;
  try {
    status = typeof provider?.status === 'function' ? provider.status() : null;
  } catch {
    status = null;
  }
  return {
    ready: status?.ready === true,
    connectionState: typeof status?.connectionState === 'string' ? status.connectionState : null,
    lastError: typeof status?.lastError === 'string' ? status.lastError : null,
  };
}

class EcpanClientService {
  #registry;
  #imConnector;
  #logger;
  /** satoriId -> { channel, listeners, detach, wiring } */
  #subscriptions = new Map();
  #channelFacades = new WeakMap();
  #providerFacades = new WeakMap();
  #closed = false;

  constructor({ registry, imConnector, logger } = {}) {
    if (!registry || typeof registry.get !== 'function' || typeof registry.has !== 'function'
      || typeof registry.keys !== 'function') {
      throw new TypeError('ecpanClient requires a provider registry.');
    }
    if (!imConnector || typeof imConnector.list !== 'function') {
      throw new TypeError('ecpanClient requires the imConnector service.');
    }
    this.#registry = registry;
    this.#imConnector = imConnector;
    this.#logger = logger;
  }

  get contractVersion() {
    return ECPAN_CLIENT_CONTRACT_VERSION;
  }

  // ---------------------------------------------------------------- plumbing

  #warn(message, error) {
    try {
      this.#logger?.warn?.(message, error);
    } catch { /* logging must never fail a subscription */ }
  }

  #records() {
    try {
      const listed = this.#imConnector.list();
      return Array.isArray(listed) ? listed : [];
    } catch (error) {
      this.#warn('[ecpan-client] imConnector.list() failed', error);
      return [];
    }
  }

  #recordFor(satoriId) {
    return this.#records().find(
      (record) => record?.platform === 'ecpan' && String(record.satoriId) === satoriId,
    ) ?? null;
  }

  #channelOf(satoriId) {
    try {
      return typeof this.#registry.channel === 'function' ? this.#registry.channel(satoriId) ?? null : null;
    } catch {
      return null;
    }
  }

  /**
   * Resolve one connected instance.
   *
   * Both identities are needed: `botId` is the connector record id a caller
   * holds, and `satoriId` is the registry key. A record that is not listed, or a
   * bot whose provider was withdrawn, resolves to `null` — never to a new
   * connection.
   */
  #entry(botId) {
    if (this.#closed) return null;
    if (typeof botId !== 'string' || !BOT_ID_PATTERN.test(botId)) return null;
    const record = this.#records().find(
      (candidate) => candidate?.platform === 'ecpan' && String(candidate.id) === botId,
    );
    if (!record) return null;
    const satoriId = String(record.satoriId ?? '');
    if (!satoriId) return null;
    const provider = this.#registry.get(satoriId);
    if (!provider) return null;
    return { botId, satoriId, record, provider, channel: this.#channelOf(satoriId) };
  }

  #channelFacade(channel) {
    let facade = this.#channelFacades.get(channel);
    if (!facade) {
      facade = restrictedFacade({
        source: channel,
        methods: ECPAN_CLIENT_CHANNEL_METHODS,
        lifecycle: new Set(CHANNEL_LIFECYCLE_MEMBERS),
      });
      this.#channelFacades.set(channel, facade);
    }
    return facade;
  }

  #providerFacade(provider) {
    let facade = this.#providerFacades.get(provider);
    if (!facade) {
      facade = restrictedFacade({
        source: provider,
        methods: ECPAN_CLIENT_PROVIDER_METHODS,
        lifecycle: new Set(PROVIDER_LIFECYCLE_MEMBERS),
        getters: { identity: () => identityOf(provider) },
      });
      this.#providerFacades.set(provider, facade);
    }
    return facade;
  }

  // ------------------------------------------------------------------- reads

  /**
   * Every connected instance: `[{ botId, satoriId, status }]`.
   *
   * "Connected" means the adapter published a provider, which happens only after
   * `provider.start()` and the verified identity (`adapter.connectProvider()`).
   * A provider that later reports `ready: false` stays listed with that status —
   * it is still the live instance, and hiding it would make a reconnect
   * indistinguishable from a removed bot.
   */
  list() {
    if (this.#closed) return [];
    const listed = [];
    for (const satoriId of this.#registry.keys()) {
      const provider = this.#registry.get(satoriId);
      if (!provider) continue;
      const record = this.#recordFor(satoriId);
      // A provider without a connector record has no `botId` to report. Skip it
      // rather than inventing an id a caller could never get back.
      if (!record) continue;
      listed.push({ botId: String(record.id), satoriId, status: statusOf(provider) });
    }
    return listed;
  }

  /**
   * One instance, or `null` when it is listed but not connected.
   *
   * `channel` is the restricted proxy described at the top of this file, and
   * `provider` is a read-only view of the connected provider (reads only: a
   * second send path would bypass the `ecpanMessaging` target ledger). When an
   * adapter published a provider without a channel handle, `channel` is `null`:
   * the absence is reported, never filled in by opening a connection.
   */
  get(botId) {
    const entry = this.#entry(botId);
    if (!entry) return null;
    return {
      botId: entry.botId,
      satoriId: entry.satoriId,
      identity: identityOf(entry.provider),
      status: statusOf(entry.provider),
      channel: entry.channel ? this.#channelFacade(entry.channel) : null,
      provider: this.#providerFacade(entry.provider),
    };
  }

  /** `{ contractVersion, count, ready, bots }` — one row per connected instance. */
  status() {
    const bots = this.list();
    return {
      contractVersion: ECPAN_CLIENT_CONTRACT_VERSION,
      count: bots.length,
      ready: bots.filter((bot) => bot.status.ready).length,
      bots: bots.map((bot) => ({
        botId: bot.botId,
        satoriId: bot.satoriId,
        ready: bot.status.ready,
        connectionState: bot.status.connectionState,
      })),
    };
  }

  // ------------------------------------------------------------ subscription

  /**
   * Fan one channel message stream out to local listeners.
   *
   * The channel's own `onMessage()` is called at most once per connected
   * channel, and the remove function it returns is held by this service. That is
   * what keeps a consumer from tearing down the shared subscription: cancelling
   * only deletes the consumer's own listener, and the page keeps one binding.
   */
  subscribe(botId, listener) {
    if (typeof listener !== 'function') {
      throw new TypeError('ecpanClient.subscribe requires a listener function.');
    }
    if (this.#closed) {
      throw clientError('ecpan-client-unavailable', 'The Ecpan client service is closed.');
    }
    if (typeof botId !== 'string' || !BOT_ID_PATTERN.test(botId)) {
      throw clientError('ecpan-client-unknown-bot',
        'An Ecpan bot id must match [A-Za-z0-9_-]{1,128}.', { botId: String(botId) });
    }
    const entry = this.#entry(botId);
    if (!entry) {
      // "No such bot" is a caller bug; "listed but not connected" is a transient
      // state a consumer may retry after the adapter reconnects.
      const known = this.#records().some(
        (record) => record?.platform === 'ecpan' && String(record.id) === botId,
      );
      throw known
        ? clientError('ecpan-client-unavailable',
          `The Ecpan bot "${botId}" is not connected, so it has no channel to subscribe to.`, { botId })
        : clientError('ecpan-client-unknown-bot', `Unknown Ecpan bot "${botId}".`, { botId });
    }
    if (!entry.channel) {
      throw clientError('ecpan-client-unavailable',
        `The Ecpan bot "${botId}" published no channel handle; messages cannot be subscribed.`, { botId });
    }

    // Each call is its own subscription. A consumer that registers the same
    // function twice therefore receives the message twice and can cancel either
    // one without silently dropping the other.
    const call = (raw) => listener(raw);

    const key = entry.satoriId;
    let state = this.#subscriptions.get(key) ?? null;
    let carried = null;
    if (state && state.channel !== entry.channel) {
      // The adapter reconnected underneath us: carry the surviving listeners to
      // the new page channel instead of leaving them on the closed one.
      carried = new Set(state.listeners);
      this.#detach(key, state);
      state = null;
    }
    if (!state) {
      state = {
        channel: entry.channel,
        listeners: carried ?? new Set(),
        detach: null,
        wiring: null,
      };
      this.#subscriptions.set(key, state);
    }
    state.listeners.add(call);
    this.#wire(key, state);

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (!state.listeners.delete(call)) return;
      if (state.listeners.size > 0) return;
      this.#detach(key, state);
    };
  }

  #wire(key, state) {
    if (state.detach || state.wiring || this.#closed) return;
    const fanout = (raw) => {
      for (const listener of [...state.listeners]) {
        try {
          const result = listener(raw);
          // A subscriber that returns a rejected promise must not turn into an
          // unhandled rejection that takes the process down.
          result?.catch?.((error) => this.#warn('[ecpan-client] a subscriber failed', error));
        } catch (error) {
          this.#warn('[ecpan-client] a subscriber failed', error);
        }
      }
    };
    state.wiring = Promise.resolve()
      .then(() => state.channel.onMessage(fanout))
      .then((detach) => {
        state.wiring = null;
        if (typeof detach !== 'function') {
          this.#warn('[ecpan-client] the Ecpan channel returned no unsubscribe handle');
          return;
        }
        if (state.listeners.size === 0 || this.#closed || this.#subscriptions.get(key) !== state) {
          // Everyone left while the subscription was being installed: release it
          // at once so the shared page keeps no orphan listener.
          try { detach(); } catch { /* the channel is going away anyway */ }
          return;
        }
        state.detach = detach;
      }, (error) => {
        state.wiring = null;
        this.#warn('[ecpan-client] could not subscribe to the Ecpan channel', error);
      });
  }

  #detach(key, state) {
    const detach = state.detach;
    state.detach = null;
    state.listeners.clear();
    if (this.#subscriptions.get(key) === state) this.#subscriptions.delete(key);
    if (typeof detach === 'function') {
      try {
        detach();
      } catch (error) {
        this.#warn('[ecpan-client] could not release the Ecpan subscription', error);
      }
    }
  }

  /**
   * Release every local listener.
   *
   * It never closes the channel or the provider: those belong to the adapter,
   * which closes them on disconnect. Disposing the plugin must not tear down the
   * official IM path underneath a still-live bot.
   */
  close() {
    this.#closed = true;
    const states = [...this.#subscriptions.values()];
    this.#subscriptions.clear();
    for (const state of states) {
      const detach = state.detach;
      state.detach = null;
      state.listeners.clear();
      if (typeof detach === 'function') {
        try {
          detach();
        } catch (error) {
          this.#warn('[ecpan-client] could not release the Ecpan subscription', error);
        }
      }
    }
  }
}

/** Build the frozen object the plugin publishes as `ctx.ecpanClient`. */
export function createEcpanClientService(options) {
  const service = new EcpanClientService({
    registry: options?.registry,
    imConnector: options?.imConnector,
    logger: options?.logger,
  });
  const bound = {
    contractVersion: ECPAN_CLIENT_CONTRACT_VERSION,
    list: () => service.list(),
    get: (botId) => service.get(botId),
    subscribe: (botId, listener) => service.subscribe(botId, listener),
    status: () => service.status(),
  };
  // The release hook stays reachable for the plugin disposer without becoming
  // part of the frozen contract surface a consumer may rely on.
  Object.defineProperty(bound, 'close', { enumerable: false, value: () => service.close() });
  return Object.freeze(bound);
}
