import { EcpanAdapter } from './adapter.mjs';
import {
  assertEcpanAppId,
  createEcpanSecret,
  ecpanAppId,
  normalizeEcpanIdentity,
  parseEcpanSecret,
} from './identity.mjs';
import { EcpanOptions, resolveEcpanOptions } from './options.mjs';

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

async function inspectLocalAccount(options) {
  const { inspectEcpanLocalAccount } = await import('../provider/index.mjs');
  return inspectEcpanLocalAccount(options);
}

function issue(code, message) {
  return { kind: 'incomplete', issues: [{ code, message }] };
}

/** Dependency injection is limited to read-only account inspection for side-effect-free tests. */
export function createEcpanPlatform({ inspectAccount = inspectLocalAccount } = {}) {
  if (typeof inspectAccount !== 'function') throw new TypeError('inspectAccount must be a function.');
  return Object.freeze({
    id: 'ecpan',
    options: EcpanOptions,
    adapter: EcpanAdapter,
    satoriId(appId) {
      return `ecpan:${appId}`;
    },
    adapterConfig(bot, options, secret) {
      const resolved = resolveEcpanOptions(options);
      const credential = parseEcpanSecret(secret);
      assertEcpanAppId(bot.appId, resolved.origin, credential.accountId);
      return { appId: bot.appId, secret, ...resolved };
    },
    async provision(session) {
      session.signal.throwIfAborted();
      const options = resolveEcpanOptions(session.options);
      const identity = normalizeEcpanIdentity(await inspectAccount({
        origin: options.origin,
        signal: session.signal,
      }));
      session.signal.throwIfAborted();
      return {
        appId: ecpanAppId(options.origin, identity.accountId),
        secret: createEcpanSecret(identity.accountId),
      };
    },
    async check(bot, options, secret, signal) {
      signal?.throwIfAborted();
      let credential;
      let resolved;
      try {
        resolved = resolveEcpanOptions(options);
        credential = parseEcpanSecret(secret);
        assertEcpanAppId(bot.appId, resolved.origin, credential.accountId);
        if (bot.owner !== undefined && bot.owner !== credential.accountId) {
          return issue('ecpan-owner-mismatch', 'The stored bot owner differs from its Ecpan credential.');
        }
      } catch (error) {
        return issue(error?.code ?? 'ecpan-secret-invalid', messageOf(error));
      }
      try {
        const identity = normalizeEcpanIdentity(await inspectAccount({ origin: resolved.origin, signal }));
        signal?.throwIfAborted();
        if (identity.accountId !== credential.accountId) {
          return issue('ecpan-account-mismatch', 'The signed-in Ecpan account differs from the provisioned account.');
        }
        return { kind: 'ready' };
      } catch (error) {
        if (signal?.aborted) throw error;
        return { kind: 'unknown', error: messageOf(error) };
      }
    },
  });
}
