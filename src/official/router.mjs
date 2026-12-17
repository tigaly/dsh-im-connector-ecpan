import { isDeepStrictEqual } from 'node:util';
import { ECPAN_FINAL_TEXT_OUTPUT } from './output.mjs';

export const ECPAN_CONVERSATION_OWNER = 'im-connector-ecpan';
export const ECPAN_COMPOSITION_RESET_REASON = 'ecpan:composition';

export function ecpanConversationKey(chatKey) {
  return `conversation:${chatKey}`;
}

function compositionOf(dispatch) {
  return {
    agentPreset: dispatch.agentPreset,
    cwd: dispatch.cwd,
    provider: dispatch.provider,
    model: dispatch.model,
    ...dispatch.restrict === undefined ? {} : { restrict: dispatch.restrict },
  };
}

/**
 * ImSourceRegistry resolves an omitted output to "none". The connector's stored
 * access is the authoritative raw input and preserves that omission.
 */
function rawDispatchOf(ctx, event) {
  if (typeof ctx.imConnector?.list !== 'function') return undefined;
  return ctx.imConnector.list().find(bot => bot.platform === 'ecpan'
    && bot.satoriId === event.bot.id
    && `im-connector:${bot.id}` === event.source.id)?.access?.dispatch;
}

function outputOf(ctx, event) {
  const { dispatch } = event.source;
  const raw = rawDispatchOf(ctx, event);
  if (raw !== undefined) return raw.output === undefined ? ECPAN_FINAL_TEXT_OUTPUT : raw.output;
  // Hand-composed tests and custom source providers can preserve the same
  // omitted/explicit distinction by leaving the property absent.
  return Object.hasOwn(dispatch, 'output') && dispatch.output !== undefined
    ? dispatch.output
    : ECPAN_FINAL_TEXT_OUTPUT;
}

async function ensureConversation(ctx, event, key) {
  const { sessions } = ctx.im;
  const composition = compositionOf(event.source.dispatch);
  let known = sessions.get(key);
  if (known !== undefined && !isDeepStrictEqual(known.composition, composition)) {
    await sessions.reset(key, ECPAN_COMPOSITION_RESET_REASON, {
      expectedGeneration: known.generation,
    });
    known = sessions.get(key);
  }
  return sessions.ensure({
    key,
    owner: ECPAN_CONVERSATION_OWNER,
    composition,
    bindings: [{
      chat: event.message.chat.key,
      writable: event.source.writable,
      home: true,
    }],
    output: outputOf(ctx, event),
  });
}

/** One stable hosted Session per Ecpan chat, ahead of the shared default dispatcher. */
export function createEcpanConversationRouter(ctx) {
  return async function route(event, next) {
    const { message, source } = event;
    if (event.bot.platform !== 'ecpan' || source.dispatch === undefined
      || message.sender.self || message.addressed !== true) {
      return next();
    }
    const key = ecpanConversationKey(message.chat.key);
    const record = await ensureConversation(ctx, event, key);
    const prior = ctx.im.sessions.deliveredTo(key, message.key);
    if (prior !== undefined) {
      return { kind: 'handled', by: ECPAN_CONVERSATION_OWNER, sessions: [prior] };
    }
    // Keep the official default id (message.key) and content ([message]).
    await event.deliver(record.sessionId, {
      mode: source.dispatch.delivery ?? 'steer',
      media: true,
    });
    return { kind: 'handled', by: ECPAN_CONVERSATION_OWNER, sessions: [record.sessionId] };
  };
}

/** Ordinary (not prepend) registration leaves official slash commands in front. */
export function registerEcpanConversationRouter(ctx) {
  const route = createEcpanConversationRouter(ctx);
  return ctx.effect(() => ctx.on('im/message', route));
}
