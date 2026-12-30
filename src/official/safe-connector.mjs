import { ImConnector, ImConnectorError } from '@deepseek-ai/dsh-im-connector';
import { policySourcesForBot } from './policy-admission.mjs';

// Keep this rule identical to src/client/validation.mjs. Host-side validation is
// required because Remote and the generic Add bot surface do not use the Client.
const CHAT_ID_PATTERN = /^[ug](?=[A-Za-z0-9_-]{1,127}$)[A-Za-z0-9_-]*[A-Za-z0-9]$/;

function invalidChats(message) {
  return new ImConnectorError('configuration', `Invalid Ecpan IM connector access.chats: ${message}`);
}

function secureEcpanAccess(access) {
  if (typeof access !== 'object' || access === null) {
    throw invalidChats('a non-empty array is required.');
  }
  const values = access.chats;
  if (!Array.isArray(values)) {
    throw invalidChats('a non-empty array is required.');
  }
  if (values.length === 0) {
    throw invalidChats('an empty allowlist would admit every chat.');
  }
  const chats = Array.from(values, value => {
    if (typeof value !== 'string') throw invalidChats('every chat ID must be a string.');
    const chat = value.trim();
    if (!CHAT_ID_PATTERN.test(chat)) throw invalidChats('chat IDs must use the Client u/g format.');
    return chat;
  });
  return {
    ...access,
    chats: [...new Set(chats)],
    users: [],
  };
}

/** Log summary of one policy-derived source (never contains user ids or prompts). */
function summarizePolicySource(source) {
  return {
    id: source.id,
    chat: Array.isArray(source.chats) && source.chats.length === 1 ? source.chats[0] : '*',
    users: Array.isArray(source.users) && source.users.length > 0 ? source.users.length : -1,
    output: source.dispatch === undefined
      ? null
      : (source.dispatch.output === undefined ? 'ecpan-final-text' : source.dispatch.output),
    writable: source.writable === true,
    store: typeof source.store === 'string' ? source.store : 'all',
  };
}

/** Log summary of the single official source that legacy mode provides. */
function summarizeLegacySource(bot) {
  const access = bot?.access ?? {};
  const dispatch = access.dispatch;
  const users = Array.isArray(access.users) ? access.users : [];
  return [{
    id: `im-connector:${bot?.id}`,
    chat: '*',
    users: users.length === 0 ? -1 : users.length,
    output: dispatch === undefined
      ? null
      : (dispatch.output === undefined ? 'ecpan-final-text' : dispatch.output),
    writable: access.writable === true,
    store: 'all',
  }];
}

/**
 * Official connector with mandatory Host-side safeguards for local Ecpan bots,
 * plus the policy admission gate (v1) lifecycle.
 *
 * Other platforms retain the official create, provision, update and
 * provideSource behavior unchanged.
 *
 * Admission modes:
 *  - `legacy`  (initial): the official `access.chats` rule is provided. The
 *               plugin's `apply` immediately calls `holdEcpanAdmissionPending`
 *               before registering the platform, so a real boot never runs the
 *               adapter with the legacy rule.
 *  - `pending` : fail-closed; no Ecpan source exists while the policy service
 *               has not been evaluated yet.
 *  - `policy`  : the only authority is `ecpanPolicyGate.snapshot()`; every
 *               reconciliation withdraws the previous rules first and provides
 *               one official source per admitted chat.
 */
export class SafeImConnector extends ImConnector {
  ecpanPolicyMode = 'legacy';
  ecpanPolicyGate = undefined;
  _ecpanPolicyUnsubscribe = undefined;
  _refreshing = false;
  _refreshAgain = false;
  _ecpanGateLog = new Map();

  async create(input) {
    if (input.platform !== 'ecpan') return super.create(input);
    const secured = {
      ...input,
      enabled: false,
      access: secureEcpanAccess(input.access),
    };
    delete secured.owner;
    return super.create(secured);
  }

  async provision(request) {
    if (request.platform !== 'ecpan') return super.provision(request);
    return super.provision({
      ...request,
      enabled: false,
      admitOwner: false,
      access: secureEcpanAccess(request.access),
    });
  }

  /**
   * The official update only schema-checks access, so an empty `chats` list
   * would silently turn an Ecpan bot into "admit every chat" — the one-click
   * "anyone" option of the Bots page. Re-apply the same Host-side safeguard as
   * create/provision, and fail closed when the stored record itself is unsafe.
   */
  async update(id, patch) {
    const existing = this.get(id);
    if (existing === undefined || existing.platform !== 'ecpan') return super.update(id, patch);
    if (patch.access === undefined) {
      // Validate only: a label or enabled toggle must not rewrite a safe record.
      secureEcpanAccess(existing.access);
      return super.update(id, patch);
    }
    return super.update(id, { ...patch, access: secureEcpanAccess(patch.access) });
  }

  /**
   * Stop admitting Ecpan traffic through the official rule before the adapter
   * platform can start. While a policy gate is active this is a no-op: the
   * active gate already owns admission.
   */
  holdEcpanAdmissionPending() {
    if (this.ecpanPolicyMode === 'policy') return;
    this.ecpanPolicyMode = 'pending';
    this.refreshEcpanAdmission();
  }

  /**
   * Install (or replace) the policy admission gate. Validation failures throw
   * synchronously; a failure while subscribing leaves admission pending and
   * revokes every Ecpan source.
   */
  installEcpanPolicyGate(gate) {
    if (gate?.version !== 1 || typeof gate.snapshot !== 'function' || typeof gate.onChange !== 'function') {
      throw new ImConnectorError('configuration', 'Invalid Ecpan policy admission gate.');
    }
    this._ecpanPolicyUnsubscribe?.();
    this._ecpanPolicyUnsubscribe = undefined;
    this.ecpanPolicyGate = {
      version: 1,
      snapshot: (...args) => gate.snapshot(...args),
      onChange: (...args) => gate.onChange(...args),
    };
    this.ecpanPolicyMode = 'policy';
    let off;
    try {
      off = gate.onChange(() => {
        this.refreshEcpanAdmission();
      });
    } catch (error) {
      // A gate that cannot notify changes cannot keep admission consistent:
      // drop it and fail closed instead of leaving stale sources behind.
      this.ecpanPolicyGate = undefined;
      this._ecpanPolicyUnsubscribe = undefined;
      this.ecpanPolicyMode = 'pending';
      this.refreshEcpanAdmission();
      throw error;
    }
    this._ecpanPolicyUnsubscribe = typeof off === 'function' ? off : undefined;
    this.refreshEcpanAdmission();
  }

  /** Withdraw the gate and fall back to `legacy` (official access) or `pending`. */
  clearEcpanPolicyGate(fallback = 'legacy') {
    const off = this._ecpanPolicyUnsubscribe;
    this._ecpanPolicyUnsubscribe = undefined;
    try {
      off?.();
    } catch {
      // The gate is being discarded; a failing unsubscribe must not keep it.
    }
    this.ecpanPolicyGate = undefined;
    this.ecpanPolicyMode = fallback === 'pending' ? 'pending' : 'legacy';
    this.refreshEcpanAdmission();
  }

  /** Restore official `access.chats` admission, unless a policy gate is active. */
  enableEcpanLegacyFallback() {
    if (this.ecpanPolicyMode === 'policy') return;
    this.ecpanPolicyMode = 'legacy';
    this.refreshEcpanAdmission();
  }

  /**
   * Reconcile every Ecpan entry against the current mode and gate snapshot.
   * Synchronous, reentrancy-safe (a nested call runs one extra round after the
   * current loop) and never throws.
   */
  refreshEcpanAdmission() {
    if (this._refreshing) {
      this._refreshAgain = true;
      return;
    }
    this._refreshing = true;
    try {
      do {
        this._refreshAgain = false;
        for (const entry of [...this.entries.values()]) {
          try {
            if (entry?.bot?.platform === 'ecpan') this.provideSource(entry);
          } catch (error) {
            this._warn('[ecpan-policy-gate] refresh failed for bot %s: %s',
              entry?.bot?.id, String(error?.message ?? error));
          }
        }
      } while (this._refreshAgain);
    } catch (error) {
      this._warn('[ecpan-policy-gate] admission refresh failed: %s', String(error?.message ?? error));
    } finally {
      this._refreshing = false;
    }
  }

  /**
   * Override of the official (TypeScript `private`) method: for Ecpan entries
   * this is a full reconcile of the entry's official admission rules. For every
   * other platform the official implementation is used untouched.
   */
  provideSource(entry) {
    const bot = entry?.bot;
    if (bot?.platform !== 'ecpan') return super.provideSource(entry);
    // Always withdraw the previous rules first (the single official source or
    // the previous round of per-chat policy sources) so two rules never coexist.
    entry.withdraw?.();
    entry.withdraw = undefined;
    if (!bot.enabled) return this._logEcpanGate(bot, [], null);
    if (this.ecpanPolicyMode === 'legacy') {
      const result = super.provideSource(entry);
      this._logEcpanGate(bot, summarizeLegacySource(bot), null);
      return result;
    }
    if (this.ecpanPolicyMode === 'pending') return this._logEcpanGate(bot, [], null);
    // policy mode
    let snapshot;
    try {
      snapshot = this.ecpanPolicyGate.snapshot();
    } catch (error) {
      this._warn('[ecpan-policy-gate] admissionSnapshot failed for bot %s: %s',
        bot.id, String(error?.message ?? error));
      snapshot = undefined;
    }
    const valid = snapshot !== undefined && snapshot !== null
      && snapshot.version === 1 && Array.isArray(snapshot.records);
    if (!valid && snapshot !== undefined && snapshot !== null) {
      this._warn('[ecpan-policy-gate] invalid admission snapshot for bot %s; denying all ecpan chats', bot.id);
    }
    const records = valid ? snapshot.records : [];
    const revision = valid && Number.isSafeInteger(snapshot.revision) ? snapshot.revision : null;
    const sources = policySourcesForBot(bot, records);
    const withdraws = [];
    for (const source of sources) {
      try {
        withdraws.push(this.home.im.sources.provide(source));
      } catch (error) {
        // One refused rule only denies that chat; other chats and bots stay.
        this._warn('[ecpan-policy-gate] source %s refused: %s', source.id, String(error?.message ?? error));
      }
    }
    entry.withdraw = () => {
      for (const withdraw of withdraws.splice(0)) {
        try {
          withdraw();
        } catch {
          // Already withdrawn by the registry.
        }
      }
    };
    this._logEcpanGate(bot, sources.map(summarizePolicySource), revision);
  }

  _warn(...args) {
    try {
      this.home?.logger?.warn?.(...args);
    } catch {
      // Logging must never change admission behavior.
    }
  }

  /**
   * One line per bot, only when it differs from the previous line for that bot:
   *   [ecpan-policy-gate] {"bot":"…","mode":"…","revision":…,"sources":[…]}
   * No secrets, prompts, message text or user id lists are logged.
   */
  _logEcpanGate(bot, sources, revision) {
    try {
      const sorted = [...sources].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const line = JSON.stringify({
        bot: bot?.id,
        mode: this.ecpanPolicyMode,
        revision: Number.isSafeInteger(revision) ? revision : null,
        sources: sorted,
      });
      const key = bot?.id;
      if (this._ecpanGateLog.get(key) === line) return;
      this.home?.logger?.info?.('[ecpan-policy-gate] %s', line);
      this._ecpanGateLog.set(key, line);
    } catch {
      // Admission logging is diagnostic only.
    }
  }
}

export default SafeImConnector;
