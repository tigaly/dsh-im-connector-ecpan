import { randomBytes } from 'node:crypto';

const IMAGE_LIMIT = 10 * 1024 * 1024;
const FILE_LIMIT = 120 * 1024 * 1024;
const MAX_ENTRIES = 1024;
// Production forbids concurrent adapters with the same id. A string key is
// stable across every Cordis proxy and across HMR replacement instances.
const registries = new Map();

function bytesOf(value) {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return null;
}

function mediaType(value, fallback) {
  return typeof value === 'string' && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/iu.test(value.trim())
    ? value.trim().toLowerCase()
    : fallback;
}

function responseName(name) {
  return encodeURIComponent(typeof name === 'string' && name.trim() ? name.trim() : 'attachment');
}

function createRegistry(bot, effectContext) {
  const entries = new Map();
  const byMessage = new Map();
  let disposed = false;
  let disposeRoute = () => {};
  let disposeLifecycle = () => {};
  const registry = {
    get disposed() { return disposed; },
    add(message, descriptor, kind, index) {
      if (disposed) throw new Error('Ecpan media registry is disposed');
      const messageId = String(message.providerMessageId ?? message.providerSeqId ?? message.messageId);
      const conversationId = String(message.conversationId);
      const key = `${conversationId}\0${messageId}\0${kind}\0${index}`;
      const previous = byMessage.get(key);
      if (previous) {
        entries.delete(previous.token);
        entries.set(previous.token, { ...previous, descriptor });
        return previous.url;
      }
      let token;
      do token = randomBytes(32).toString('base64url'); while (entries.has(token));
      const url = bot.getInternalUrl(`/_ecpan/media/${token}`);
      const entry = {
        key,
        token,
        url,
        messageId,
        conversationId,
        kind,
        index,
        descriptor,
      };
      entries.set(token, entry);
      byMessage.set(key, entry);
      if (entries.size > MAX_ENTRIES) {
        const oldestToken = entries.keys().next().value;
        const oldest = entries.get(oldestToken);
        entries.delete(oldestToken);
        byMessage.delete(oldest.key);
      }
      return url;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      // Remove this instance's route before another registry can serve tokens.
      disposeRoute();
      // Detach the lifecycle effect now; its callback becomes an idempotent no-op.
      disposeLifecycle();
      // An old HMR instance must never delete its replacement's registry.
      if (registries.get(bot.id) === registry) registries.delete(bot.id);
      entries.clear();
      byMessage.clear();
    },
  };
  disposeRoute = bot.defineInternalRoute('/_ecpan/media/:token', async (request, routedBot) => {
    if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 });
    if (routedBot.id !== bot.id) return new Response('Forbidden', { status: 403 });
    if (disposed) return new Response('Ecpan attachment registry is disposed', { status: 404 });
    const entry = entries.get(request.params.token);
    if (!entry) return new Response('Ecpan attachment is unknown or expired', { status: 404 });
    try {
      const loaded = await entry.descriptor.load({ signal: request.signal });
      const data = bytesOf(loaded?.data);
      if (!data) return new Response('Ecpan attachment returned no bytes', { status: 502 });
      const maximum = entry.kind === 'image' ? IMAGE_LIMIT : FILE_LIMIT;
      if (data.byteLength > maximum) {
        return new Response(`Ecpan ${entry.kind} exceeds the ${maximum}-byte limit`, { status: 413 });
      }
      const type = mediaType(loaded?.mediaType ?? entry.descriptor.mediaType, 'application/octet-stream');
      const name = entry.descriptor.name ?? loaded?.name ?? 'attachment';
      return new Response(data, {
        status: 200,
        headers: {
          'content-type': type,
          'content-length': String(data.byteLength),
          'content-disposition': `${entry.kind === 'image' ? 'inline' : 'attachment'}; filename*=UTF-8''${responseName(name)}`,
          'cache-control': 'private, no-store',
        },
      });
    } catch {
      return new Response('Ecpan attachment bytes are unavailable', { status: 502 });
    }
  });
  try {
    disposeLifecycle = effectContext.effect(() => () => registry.dispose(), `ecpan-media-registry:${bot.id}`);
  } catch (error) {
    disposeRoute();
    throw error;
  }
  return registry;
}

/** One stable bot-scoped router; every token closes over exactly one message descriptor. */
export function ecpanInboundMediaRegistry(bot, { replace = false } = {}) {
  if (!bot || typeof bot.defineInternalRoute !== 'function' || typeof bot.getInternalUrl !== 'function') return null;
  const effectContext = bot._internalRouter?.ctx ?? bot.ctx;
  if (!effectContext || typeof effectContext.effect !== 'function') return null;
  const previous = registries.get(bot.id);
  if (previous && !previous.disposed && !replace) return previous;
  previous?.dispose();
  const registry = createRegistry(bot, effectContext);
  registries.set(bot.id, registry);
  return registry;
}
