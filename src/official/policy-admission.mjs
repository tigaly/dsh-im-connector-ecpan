import { createRequire } from 'node:module';

/**
 * Policy admission v1: pure derivation of the official `im.sources` rules from
 * the `ecpan_policy` records, plus the installation probe used at cold start.
 *
 * `ecpan_policy` records are the single authority for inbound admission while
 * the policy plugin is active. Empty/absent/corrupt data must therefore never
 * produce a source (official `admit()` treats no match as "remember only").
 */

export const ECPAN_POLICY_ADMISSION_VERSION = 1;
export const POLICY_SOURCE_SEGMENT = '|policy|';
export const POLICY_CHAT_ID_PATTERN = /^[ug](?=[A-Za-z0-9_-]{1,127}$)[A-Za-z0-9_-]*[A-Za-z0-9]$/;

/** Official source id of one policy-derived per-chat admission rule. */
export function policySourceId(botId, chatId) {
  return `im-connector:${botId}${POLICY_SOURCE_SEGMENT}${chatId}`;
}

/** True only for a source derived from this bot's policy records. */
export function isPolicySourceId(botId, sourceId) {
  return typeof sourceId === 'string' && sourceId.startsWith(`im-connector:${botId}${POLICY_SOURCE_SEGMENT}`);
}

/**
 * `rawDispatchOf` matcher: accepts the legacy official per-bot id and the
 * per-chat policy ids; never matches a different bot (the bot id is followed
 * by `|` or the end of the string).
 */
export function isConnectorSourceId(botId, sourceId) {
  if (typeof sourceId !== 'string') return false;
  return sourceId === `im-connector:${botId}` || isPolicySourceId(botId, sourceId);
}

/** chatKey (`<satoriId>|<u|g><id>`) -> chatId, or null when malformed/foreign. */
export function chatIdOfPolicyRecord(chatKey, satoriId) {
  if (typeof chatKey !== 'string' || typeof satoriId !== 'string' || satoriId === '') return null;
  const parts = chatKey.split('|');
  if (parts.length !== 2 || parts[0] !== satoriId || !POLICY_CHAT_ID_PATTERN.test(parts[1])) return null;
  return parts[1];
}

/**
 * Deep, independent copy of the raw dispatch with the connector's output
 * semantics made explicit: the official SourceConfig resolves an omitted
 * `output` to `none`, while connector semantics are `ecpan-final-text`.
 */
function normalizedDispatch(rawDispatch) {
  let copy;
  try {
    copy = structuredClone(rawDispatch);
  } catch {
    copy = rawDispatch;
  }
  if (copy === null || typeof copy !== 'object' || Array.isArray(copy)) copy = {};
  const output = rawDispatch?.output === undefined ? 'ecpan-final-text' : rawDispatch.output;
  return { ...copy, output };
}

/**
 * Derive every official source rule one ecpan bot is allowed to have from the
 * policy records. Pure; never throws for malformed records — invalid entries
 * are skipped (fail-closed).
 *
 * Rules:
 *  - exactly two-segment chatKey whose satoriId is this bot's;
 *  - direct chats (`u…`) always need at least one user id (`mode:'open'` does
 *    not apply to direct chats);
 *  - groups (`g…`) with `mode:'open'` admit the whole group (`users: []`);
 *    otherwise they need at least one user id;
 *  - `users[].id` is used verbatim (bare sender.id); no prefix stripping;
 *  - `store:'all'` is explicit so un-addressed group messages still reach the
 *    policy handler (needed for `freeResponse`).
 */
export function policySourcesForBot(bot, records) {
  const out = [];
  const access = bot?.access;
  const rawDispatch = access?.dispatch;
  const seen = new Set();
  for (const record of Array.isArray(records) ? records : []) {
    const chatId = chatIdOfPolicyRecord(record?.chatKey, bot?.satoriId);
    if (chatId === null || seen.has(chatId)) continue;
    const direct = chatId.startsWith('u');
    const ids = [];
    for (const user of Array.isArray(record?.users) ? record.users : []) {
      const id = user?.id;
      if (typeof id === 'string' && id !== '' && !ids.includes(id)) ids.push(id);
    }
    let users;
    if (direct) {
      if (ids.length === 0) continue;
      users = ids;
    } else if (record?.mode === 'open') {
      users = [];
    } else {
      if (ids.length === 0) continue;
      users = ids;
    }
    seen.add(chatId);
    const source = {
      id: policySourceId(bot.id, chatId),
      bot: bot.satoriId,
      chats: [chatId],
      users,
      writable: access?.writable === true,
      store: 'all',
    };
    if (rawDispatch !== undefined) source.dispatch = normalizedDispatch(rawDispatch);
    out.push(source);
  }
  return out;
}

let policyPackageCached;

/**
 * Positive probe: is `@tigaly/dsh-ecpan-policy` resolvable from this package?
 * Used at cold start to tell "policy not installed" (legacy fallback) from
 * "installed but its service has not appeared yet" (stay pending, fail-closed).
 */
export function detectPolicyPackage() {
  if (policyPackageCached !== undefined) return policyPackageCached;
  try {
    createRequire(import.meta.url).resolve('@tigaly/dsh-ecpan-policy/package.json');
    policyPackageCached = true;
  } catch {
    policyPackageCached = false;
  }
  return policyPackageCached;
}
