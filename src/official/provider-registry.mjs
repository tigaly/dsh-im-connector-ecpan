/**
 * Live-provider registry of the Ecpan platform adapter.
 *
 * The messaging service must reuse the provider instance the adapter already
 * connected: a second CDP client would double every page subscription, split
 * the per-chat cursor and publish two senders for one account. The adapter
 * therefore publishes its provider here when `connectProvider()` succeeds and
 * withdraws it on `disconnect()`; the service only ever reads.
 *
 * Keys are the Satori bot id (`ecpan:<appId>`). That is exactly the `satoriId`
 * the connector stores on the bot record, so `imConnector.list()` maps a local
 * `botId` onto a registry entry without guessing, and `adapter.id` is the same
 * string by construction (`EcpanAdapter` is built with `id: ecpan:<appId>`).
 *
 * One entry describes one live connection, so it carries both handles that
 * connection owns: the provider (the normalized, receipt-producing boundary) and
 * the page channel underneath it (the raw JSSDK session). Providers are read by
 * `ecpanMessaging`; the channel is read by `ecpanClient`, which only ever wraps
 * it in a restricted proxy.
 */
export function createEcpanProviderRegistry() {
  const entries = new Map();
  const assertKey = (key) => {
    if (typeof key !== 'string' || !key) {
      throw new TypeError('Ecpan provider registry keys must be non-empty strings.');
    }
    return key;
  };
  return Object.freeze({
    /**
     * Publish one live provider. A later registration for the same key wins, so
     * an adapter that reconnects under the same id replaces its own entry.
     * @param channelGetter optional getter of the page channel that provider
     *   owns. `ctx.ecpanClient` needs the channel for the methods the provider
     *   does not republish (`findSession`, `sendImage`, ...), and it must be the
     *   very channel this provider connected: a second `EcpanChannel.connect()`
     *   would be the second CDP connection the whole architecture forbids.
     * @returns the disposer that withdraws this exact entry, and nothing when a
     *   newer registration already replaced it.
     */
    register(key, getter, channelGetter) {
      assertKey(key);
      if (typeof getter !== 'function') {
        throw new TypeError('Ecpan provider registry getters must be functions.');
      }
      if (channelGetter !== undefined && typeof channelGetter !== 'function') {
        throw new TypeError('Ecpan provider registry channel getters must be functions.');
      }
      const entry = { getter, channelGetter: channelGetter ?? null };
      entries.set(key, entry);
      const withdraw = () => {
        if (entries.get(key) !== entry) return false;
        entries.delete(key);
        return true;
      };
      /** The publication handle, for callers that keep it: `unregister(key, entry)` accepts it. */
      withdraw.withdraw = withdraw;
      return withdraw;
    },

    /**
     * Withdraw one provider.
     *
     * `entry` is the value `register()` returned for that publication. Passing it
     * makes the withdrawal identity-checked, which is what a caller must do when
     * a newer instance may already have published the same key: an unconditional
     * delete would let a disconnecting predecessor remove its successor and
     * silently disable every send until the next reconnect.
     * @returns whether an entry was removed.
     */
    unregister(key, entry) {
      if (typeof key !== 'string') return false;
      if (entry === undefined) {
        if (!entries.has(key)) return false;
        entries.delete(key);
        return true;
      }
      const withdraw = typeof entry === 'function' ? entry : entry?.withdraw;
      if (typeof withdraw !== 'function') return false;
      return withdraw() === true;
    },

    /** Whether a connected provider was published for this Satori bot id. */
    has(key) {
      return typeof key === 'string' && entries.has(key);
    },

    /** Published Satori bot ids, in registration order. */
    keys() {
      return [...entries.keys()];
    },

    /**
     * The live provider of one bot, or `null` when it is not connected.
     * A getter that throws (an adapter already tearing down) is treated as
     * disconnected rather than propagating into a send.
     */
    get(key) {
      const entry = typeof key === 'string' ? entries.get(key) : undefined;
      if (!entry) return null;
      try {
        return entry.getter() ?? null;
      } catch {
        return null;
      }
    },

    /**
     * The live page channel of one bot, or `null` when it is not connected.
     *
     * This is the raw JSSDK handle, not a consumer-safe view: it owns `close()`
     * and the single page subscription. It is published here only so
     * `client-service.mjs` can wrap it in a restricted proxy; a getter that
     * throws (a tearing-down adapter) or a registration without a channel
     * getter both read as "no channel", which is what a caller must show as
     * unavailable rather than open a second connection for.
     */
    channel(key) {
      const entry = typeof key === 'string' ? entries.get(key) : undefined;
      if (!entry?.channelGetter) return null;
      try {
        return entry.channelGetter() ?? null;
      } catch {
        return null;
      }
    },
  });
}

/**
 * The process-wide registry shared by `adapter.mjs`, `index.mjs` and the
 * messaging service.
 *
 * It must survive a second module instance: a row reload, a bundle reinstall or
 * a peer-resolved duplicate all evaluate this file again, and a module-scoped
 * singleton would then give the adapter and `ecpanMessaging` two different
 * maps — the provider would be published into one and looked up in the other,
 * which reads exactly like "the adapter is not connected" while the bot is in
 * fact online. Keying the global by symbol keeps one registry per process
 * without widening the bot configuration contract. Tests still get isolation by
 * assigning their own registry to the adapter instance field.
 */
const REGISTRY_KEY = Symbol.for('@tigaly/dsh-im-connector-ecpan/provider-registry');

export const ecpanProviderRegistry = globalThis[REGISTRY_KEY]
  ?? (globalThis[REGISTRY_KEY] = createEcpanProviderRegistry());
