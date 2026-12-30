import { createEcpanClientService } from './client-service.mjs';
import { describeError, logDiagnostic } from './diagnostics.mjs';
import { createEcpanMemoSidecar } from './memo.mjs';
import { openEcpanMemoStore } from './memo-store.mjs';
import { createEcpanPlatform } from './platform.mjs';
import { createEcpanMessaging } from './messaging.mjs';
import { openEcpanMessagingStore } from './messaging-store.mjs';
import { registerEcpanFinalTextOutput } from './output.mjs';
import { detectPolicyPackage } from './policy-admission.mjs';
import { ecpanProviderRegistry } from './provider-registry.mjs';
import { registerEcpanConversationRouter } from './router.mjs';

export const name = 'im-connector-ecpan';
export const inject = ['imConnector', 'http'];

export const platform = createEcpanPlatform();

/**
 * Map a Satori bot id to the connector bot record id.
 *
 * Memo rows are keyed by the record id because that is the `botId` `listBots()`
 * hands to rdmgmt; the two identities only meet here (`satoriId` is the Satori
 * one). A bot that is currently unlisted resolves to nothing, and the capture is
 * skipped loudly instead of guessing.
 */
function ecpanBotIdResolver(imConnector) {
  return (satoriId) => {
    const listed = typeof imConnector?.list === 'function' ? imConnector.list() : null;
    const record = Array.isArray(listed)
      ? listed.find((candidate) => candidate?.platform === 'ecpan' && String(candidate.satoriId) === satoriId)
      : undefined;
    return record ? String(record.id) : null;
  };
}

/**
 * Publish `ctx.ecpanMessaging` for the plugin's lifetime.
 *
 * The unit is opened while the plugin loads, so a damaged or unwritable store
 * fails here instead of at the first daily report, and the whole registration
 * lives in a nested injected scope: withdrawing `storageDomain` (or the plugin)
 * releases the service, and the store closes only after every dependent has
 * let go of it.
 *
 * The memo unit is opened next to it and, unlike the messaging unit, may fail
 * without taking the service down: sends and receipts keep working, capture is
 * disabled, and `memo.list`/`memo.ack` fail with `ecpan-memo-unavailable` while
 * the failure is logged at load time.
 *
 * The provider registry is the module-level one the adapter publishes into. The
 * IM connector instantiates adapters from this frozen platform object, so the
 * module instance is the only handle both halves can share without widening the
 * bot configuration contract.
 */
async function registerEcpanMessaging(ctx) {
  const imConnector = ctx.imConnector;
  // `inject` waits for the storage domain; it must not be skipped when the
  // service is not mounted yet. A cold boot can apply this plugin before
  // `storageDomain` appears, and the old early return then left
  // `ecpanMessaging` and `ecpanClient` unpublished for the whole session: the
  // IM rows looked active while every consumer reported "not connected".
  await ctx.inject(['storageDomain'], async (scoped) => {
    const storageDomain = scoped.get?.('storageDomain') ?? ctx.get('storageDomain');
    if (!storageDomain || typeof storageDomain.open !== 'function') {
      logDiagnostic('services.unavailable', { reason: 'storageDomain-missing' });
      return;
    }
    const store = await openEcpanMessagingStore(storageDomain);
    let memoStore = null;
    let memoFailure = null;
    try {
      memoStore = await openEcpanMemoStore(storageDomain);
    } catch (error) {
      // Captured, not swallowed: `memo.status()` reports this to the caller and
      // `memo.list`/`memo.ack` refuse with it, so a disabled outbox can never be
      // mistaken for an empty one.
      memoFailure = error;
      ctx.logger?.warn?.('[ecpan-memo] the memo unit could not be opened; capture is disabled', error);
    }
    const memo = createEcpanMemoSidecar({
      store: memoStore,
      failure: memoFailure,
      logger: ctx.logger,
      now: () => Date.now(),
      resolveBotId: ecpanBotIdResolver(imConnector),
    });
    const service = createEcpanMessaging({
      registry: ecpanProviderRegistry,
      imConnector,
      storageDomain,
      store,
      memo,
      logger: ctx.logger,
      now: () => Date.now(),
    });
    // Registered before the service so it is disposed after it: the unit must
    // outlive every caller that is still draining an operation. The listener is
    // registered after the disposer, so it stops feeding the store first.
    scoped.effect(() => async () => {
      await service.close();
      await store.close();
      await memo.close();
      await memoStore?.close();
    }, 'ecpan messaging storage');
    scoped.effect(() => memo.attach(scoped), 'ecpan memo capture');
    scoped.provide('ecpanMessaging', service);
    logDiagnostic('services.provided', {
      name: 'ecpanMessaging',
      contractVersion: service.contractVersion,
    });

    // `ctx.ecpanClient` shares the very same connection with other plugins: it
    // reads the provider and channel the adapter published into the registry and
    // never connects anything itself. It shares this scope (and therefore this
    // lifetime) with `ecpanMessaging`, so a reload withdraws both handles
    // together; disposing it only drops its own channel listeners.
    const client = createEcpanClientService({
      registry: ecpanProviderRegistry,
      imConnector,
      logger: ctx.logger,
    });
    scoped.effect(() => () => client.close(), 'ecpan client subscriptions');
    scoped.provide('ecpanClient', client);
    let clientBots = null;
    try {
      clientBots = client.list().length;
    } catch {
      clientBots = null;
    }
    logDiagnostic('services.provided', {
      name: 'ecpanClient',
      contractVersion: client.contractVersion,
      bots: clientBots,
    });
  });
}

export async function apply(ctx) {
  logDiagnostic('plugin.apply.start', {});
  // Fail closed before the adapter platform can start: while the policy
  // service has not been evaluated no Ecpan admission rule may exist, not even
  // the official access.chats fallback.
  ctx.imConnector.holdEcpanAdmissionPending?.();
  ctx.effect(() => ctx.imConnector.registerPlatform(platform));
  // The desktop host keeps every logger.warn in memory, so a bot that never
  // reaches `running` leaves the Bots page saying "offline" with no cause. One
  // bounded snapshot right after registration and a couple more once the
  // connector has had time to reconcile makes that state readable after the
  // fact without a debugger.
  registerConnectorDiagnostics(ctx);
  // imConnector itself injects im; this nested scope keeps the public inject
  // contract stable while allowing the registration-only test double to omit it.
  if (ctx.get('im') === undefined) return;
  await ctx.inject(['im'], (scoped) => {
    registerEcpanFinalTextOutput(scoped);
    registerEcpanConversationRouter(scoped);
  });
  registerEcpanPolicyAdmission(ctx);
  await registerEcpanMessaging(ctx);
  logDiagnostic('plugin.apply.done', {});
}

/**
 * Bind the optional `@tigaly/dsh-ecpan-policy` service to the connector's
 * admission gate.
 *
 * - policy package not installed at cold start -> legacy (official access.chats);
 * - installed but its service has not appeared yet -> stay pending (fail-closed);
 * - service with admission contract v1 -> policy gate;
 * - older service without the contract -> legacy fallback with a warning;
 * - service withdrawn/reloaded -> considered again from a clean state; while
 *   absent the connector falls back to legacy (runtime uninstall lever).
 *
 * Synchronous and never throws; the nested `inject` only observes the service
 * lifetime and does not block `apply`.
 */
export function registerEcpanPolicyAdmission(ctx, options = {}) {
  const connector = ctx.imConnector;
  const logger = options.logger ?? ctx.logger;
  if (typeof connector?.installEcpanPolicyGate !== 'function') {
    logger?.warn?.('[ecpan-policy-gate] connector does not support the policy admission gate');
    return;
  }
  const policyInstalled = options.policyInstalled ?? detectPolicyPackage;
  let evaluated;
  function evaluate(svc) {
    if (svc === undefined || svc === null || svc === evaluated) return;
    evaluated = svc;
    const capable = svc.admission === true && svc.admissionContractVersion === 1
      && typeof svc.admissionSnapshot === 'function' && typeof svc.onChange === 'function';
    if (!capable) {
      logger?.warn?.('[ecpan-policy-gate] ecpanPolicy lacks the admission contract v1; falling back to official access.chats');
      connector.enableEcpanLegacyFallback();
      return;
    }
    try {
      connector.installEcpanPolicyGate({
        version: 1,
        snapshot: () => svc.admissionSnapshot(),
        onChange: (listener) => svc.onChange(listener),
      });
    } catch (error) {
      logger?.warn?.('[ecpan-policy-gate] policy gate install failed; keeping ecpan admission fail-closed', error);
    }
  }
  const initial = ctx.get('ecpanPolicy');
  if (initial !== undefined && initial !== null) evaluate(initial);
  else if (policyInstalled() !== true) {
    logger?.info?.('[ecpan-policy-gate] ecpan policy package is not installed; using official access.chats fallback');
    connector.enableEcpanLegacyFallback();
  }
  // The policy service can appear after the connector or be reloaded: evaluate
  // it when it shows up and reset when its scope is withdrawn.
  ctx.inject(['ecpanPolicy'], (scoped) => {
    evaluate(scoped.get('ecpanPolicy'));
    scoped.effect(() => () => {
      evaluated = undefined;
      connector.clearEcpanPolicyGate('legacy');
    });
  });
}

function registerConnectorDiagnostics(ctx) {
  const snapshot = (reason) => {
    try {
      const connector = ctx.imConnector;
      const platforms = typeof connector?.platforms === 'function' ? connector.platforms() : [];
      const listed = typeof connector?.list === 'function' ? connector.list() : [];
      const bots = (Array.isArray(listed) ? listed : []).map((bot) => {
        let state;
        try {
          state = typeof connector.state === 'function' ? connector.state(bot.id) : undefined;
        } catch (error) {
          state = { kind: 'state-unavailable', error: describeError(error) };
        }
        return {
          id: bot.id,
          platform: bot.platform,
          enabled: bot.enabled,
          satoriId: bot.satoriId,
          state,
        };
      });
      logDiagnostic('connector.snapshot', {
        reason,
        platforms,
        providers: ecpanProviderRegistry.keys(),
        services: {
          ecpanMessaging: Boolean(ctx.get('ecpanMessaging')),
          ecpanClient: Boolean(ctx.get('ecpanClient')),
        },
        bots,
      });
    } catch (error) {
      logDiagnostic('connector.snapshot.failed', { reason, ...describeError(error) });
    }
  };
  snapshot('apply');
  ctx.effect(() => {
    const timers = [3000, 15000].map((delay) => {
      const timer = setTimeout(() => snapshot(`apply+${delay}ms`), delay);
      timer.unref?.();
      return timer;
    });
    return () => {
      for (const timer of timers) clearTimeout(timer);
    };
  });
}

export { EcpanAdapter, normalizedMessageToInbound } from './adapter.mjs';
export {
  createEcpanClientService,
  ECPAN_CLIENT_CHANNEL_METHODS,
  ECPAN_CLIENT_CONTRACT_VERSION,
  ECPAN_CLIENT_PROVIDER_METHODS,
} from './client-service.mjs';
export {
  createEcpanSecret,
  ecpanAppId,
  parseEcpanSecret,
} from './identity.mjs';
export { ECPAN_MEMO_DTO_VERSION, createEcpanMemoSidecar, publicMemoItem } from './memo.mjs';
export {
  ECPAN_MEMO_DOMAIN,
  ECPAN_MEMO_DOMAIN_NAME,
  ECPAN_MEMO_RECORD_VERSION,
  openEcpanMemoStore,
} from './memo-store.mjs';
export { createEcpanPlatform } from './platform.mjs';
export { resolveEcpanOptions } from './options.mjs';
export { ECPAN_MESSAGING_DOMAIN, ECPAN_MESSAGING_DOMAIN_NAME } from './messaging-store.mjs';
export {
  chatIdOfPolicyRecord,
  detectPolicyPackage,
  ECPAN_POLICY_ADMISSION_VERSION,
  isConnectorSourceId,
  isPolicySourceId,
  POLICY_CHAT_ID_PATTERN,
  POLICY_SOURCE_SEGMENT,
  policySourceId,
  policySourcesForBot,
} from './policy-admission.mjs';
export { createEcpanProviderRegistry, ecpanProviderRegistry } from './provider-registry.mjs';
