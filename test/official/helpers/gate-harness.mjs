import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { Satori } from '@deepseek-ai/cordis-plugin-im-core';
import { SafeImConnector } from '../../../src/official/safe-connector.mjs';

const noopAdapter = { name: 'gate-harness-noop-adapter', apply() {} };

/** Recording fake of the policy admission gate (connector side contract v1). */
export function createFakeGate(initialRecords = []) {
  const listeners = new Set();
  let snapshot = { version: 1, revision: 0, records: initialRecords };
  let unsubscribed = 0;
  const state = { snapshotCalls: 0, onChangeCalls: 0, failSnapshot: false, failOnChange: false };
  const gate = {
    version: 1,
    snapshot() {
      state.snapshotCalls += 1;
      if (state.failSnapshot) throw new Error('snapshot exploded');
      return snapshot;
    },
    onChange(listener) {
      state.onChangeCalls += 1;
      if (state.failOnChange) throw new Error('onChange exploded');
      listeners.add(listener);
      let done = false;
      return () => {
        if (done) return;
        done = true;
        unsubscribed += 1;
        listeners.delete(listener);
      };
    },
    get listenerCount() { return listeners.size; },
    get unsubscribed() { return unsubscribed; },
    get snapshotCalls() { return state.snapshotCalls; },
    get onChangeCalls() { return state.onChangeCalls; },
    get failSnapshot() { return state.failSnapshot; },
    set failSnapshot(value) { state.failSnapshot = value; },
    get failOnChange() { return state.failOnChange; },
    set failOnChange(value) { state.failOnChange = value; },
    setRecords(records, revision) {
      const previous = snapshot !== null && typeof snapshot === 'object'
        && Number.isSafeInteger(snapshot.revision) ? snapshot.revision : 0;
      snapshot = { version: 1, revision: revision ?? previous + 1, records };
      gate.notify();
    },
    setRawSnapshot(next) { snapshot = next; },
    notify() { for (const listener of [...listeners]) listener('set'); },
  };
  return gate;
}

/** Recording logger for the fake ctx of `registerEcpanPolicyAdmission`. */
export function createRecordingLogger() {
  const warnings = [];
  const infos = [];
  return {
    warnings,
    infos,
    warn(...args) { warnings.push(args); },
    info(...args) { infos.push(args); },
  };
}

/**
 * Real Cordis Context + real official ImConnector base + SafeImConnector, with
 * an in-memory official-like sources registry (duplicate ids throw, withdraw is
 * idempotent, provide/withdraw order and rule coexistence are recorded).
 */
export async function createGateHarness(t, { other = false } = {}) {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const bots = new Map();
  const credentials = new Map();
  const sources = new Map();
  const events = [];
  const violations = [];
  const logs = [];
  ctx.logger.exporter({
    colors: 0,
    levels: { default: 3 },
    export: (message) => logs.push(message),
  });
  const table = {
    entries: () => bots.entries(),
    async put(key, value) { bots.set(key, structuredClone(value)); },
    async delete(key) { bots.delete(key); },
  };
  function checkCoexistence() {
    for (const bot of bots.values()) {
      const officialId = `im-connector:${bot.id}`;
      const prefix = `${officialId}|policy|`;
      const hasOfficial = sources.has(officialId);
      const hasPolicy = [...sources.keys()].some((id) => id.startsWith(prefix));
      if (hasOfficial && hasPolicy) {
        violations.push({ bot: bot.id, ids: [...sources.keys()].sort() });
      }
    }
  }
  ctx.provide('im', {
    sources: {
      check(source) {
        assert.ok(source.id && source.bot);
      },
      provide(source) {
        assert.ok(source && typeof source.id === 'string' && typeof source.bot === 'string');
        if (sources.has(source.id)) throw new Error(`duplicate admission source ${source.id}`);
        sources.set(source.id, source);
        events.push({ op: 'provide', id: source.id, source });
        checkCoexistence();
        let withdrawn = false;
        return () => {
          if (withdrawn) return;
          withdrawn = true;
          sources.delete(source.id);
          events.push({ op: 'withdraw', id: source.id });
          checkCoexistence();
        };
      },
      list() { return [...sources.values()]; },
    },
  });
  ctx.provide('storageDomain', {
    async open() {
      return { table: name => { assert.equal(name, 'bots'); return table; }, async close() {} };
    },
  });
  ctx.provide('credentials', {
    async readRecord(key) { return credentials.get(key); },
    async modifyRecord(key, update) {
      const record = await update(credentials.get(key));
      credentials.set(key, record);
      return record;
    },
    async deleteRecord(key) { credentials.delete(key); },
  });
  await ctx.plugin(Satori);
  await ctx.plugin(SafeImConnector);
  // Keep real Ecpan access validation out of the picture: the platform only
  // needs the satori identity and an adapter that does nothing.
  const ecpan = {
    id: 'ecpan',
    options: value => value,
    adapter: noopAdapter,
    satoriId: appId => `ecpan:${appId}`,
    adapterConfig: () => ({}),
  };
  const otherPlatform = {
    id: 'other',
    options: value => value,
    adapter: noopAdapter,
    satoriId: appId => `other:${appId}`,
    adapterConfig: () => ({}),
  };
  await ctx.plugin({
    name: 'gate-harness-platforms',
    inject: ['imConnector'],
    apply(context) {
      return context.effect(() => {
        const withdrawEcpan = context.imConnector.registerPlatform(ecpan);
        const withdrawOther = other ? context.imConnector.registerPlatform(otherPlatform) : undefined;
        return async () => {
          await withdrawOther?.();
          await withdrawEcpan();
        };
      });
    },
  });
  const connector = ctx.imConnector;
  const ecpanIds = (botId) => [...sources.keys()]
    .filter((id) => id === `im-connector:${botId}` || id.startsWith(`im-connector:${botId}|policy|`))
    .sort();
  const policyIds = (botId) => [...sources.keys()]
    .filter((id) => id.startsWith(`im-connector:${botId}|policy|`))
    .sort();
  const logLines = (type = 'info') => logs.filter((message) => message.type === type
    && typeof message.args?.[0] === 'string'
    && message.args[0].startsWith('[ecpan-policy-gate]'));
  const gateLogs = () => logLines('info')
    .filter((message) => message.args[0] === '[ecpan-policy-gate] %s')
    .map((message) => JSON.parse(message.args[1]));
  const otherIds = () => {
    const ecpan = new Set();
    for (const bot of bots.values()) {
      if (bot.platform !== 'ecpan') continue;
      ecpan.add(`im-connector:${bot.id}`);
      for (const id of sources.keys()) {
        if (id.startsWith(`im-connector:${bot.id}|policy|`)) ecpan.add(id);
      }
    }
    return [...sources.keys()].filter((id) => !ecpan.has(id)).sort();
  };

  return {
    ctx, connector, bots, credentials, sources, events, violations, logs,
    ecpanIds, policyIds, otherIds, logLines, gateLogs,
  };
}

/** Create an enabled ecpan bot through the public SafeImConnector API. */
export async function createEnabledEcpanBot(connector, {
  appId = 'app-one', chats = ['u9999'], writable = true, dispatch,
} = {}) {
  const access = {
    chats,
    users: [],
    writable,
    ...dispatch === undefined ? {} : { dispatch },
  };
  const bot = await connector.create({
    platform: 'ecpan',
    label: `bot ${appId}`,
    appId,
    secret: `secret-${appId}`,
    enabled: false,
    access,
  });
  return connector.update(bot.id, { enabled: true });
}

export const BASE_DISPATCH = Object.freeze({
  agentPreset: 'chat',
  provider: 'p',
  model: 'm',
  cwd: 'D:\\x',
  delivery: 'steer',
  prompt: 'hello',
});
