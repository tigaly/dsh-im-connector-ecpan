import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { Satori, Status } from '@deepseek-ai/cordis-plugin-im-core';
import { EcpanAdapter } from '../../src/official/adapter.mjs';
import { ECPAN_CURSOR_DOMAIN } from '../../src/official/cursor-store.mjs';
import { createEcpanSecret, ecpanAppId } from '../../src/official/identity.mjs';
import { DEFAULT_ECPAN_OPTIONS } from '../../src/official/options.mjs';
import { createMemoryCursorStore } from '../../src/provider/cursor-store.mjs';
import { deferred } from '../provider/fake-channel.mjs';
import { FakeProvider, mountFakeProvider } from './helpers/fake-provider.mjs';

function trackedMemoryStore() {
  const memory = createMemoryCursorStore();
  const state = { closeCalls: 0, store: null };
  state.store = {
    load: () => memory.load(),
    save: value => memory.save(value),
    async close() { state.closeCalls += 1; },
  };
  return state;
}

test('adapter disconnect is idempotent and releases the exact store passed to its provider', async (t) => {
  const tracked = trackedMemoryStore();
  const { bot, provider } = await mountFakeProvider(t, { cursorStore: tracked.store });
  assert.strictEqual(provider.options.cursorStore, tracked.store);
  assert.equal('secret' in provider.options, false);
  assert.equal('appId' in provider.options, false);

  const first = bot.disconnect();
  assert.strictEqual(bot.disconnect(), first);
  await first;
  await bot.disconnect();
  assert.equal(provider.closeCalls, 1);
  assert.equal(tracked.closeCalls, 1);
  assert.equal(bot.provider, null);
  assert.equal(bot.cursorStore, null);
  assert.equal(bot.status, Status.OFFLINE);
});

test('adapter waits for provider close before closing durable cursor storage', async (t) => {
  const tracked = trackedMemoryStore();
  const { bot, provider } = await mountFakeProvider(t, { cursorStore: tracked.store });
  const gate = deferred();
  const entered = deferred();
  const close = provider.close.bind(provider);
  provider.close = async () => {
    entered.resolve();
    await gate.promise;
    return close();
  };
  const disconnecting = bot.disconnect();
  await entered.promise;
  assert.equal(tracked.closeCalls, 0);
  gate.resolve();
  try {
    await disconnecting;
  } finally {
    gate.resolve();
  }
  assert.equal(provider.closeCalls, 1);
  assert.equal(tracked.closeCalls, 1);
});

test('provider start failure closes its channel and the adapter-owned cursor store', async (t) => {
  const tracked = trackedMemoryStore();
  const startError = Object.assign(new Error('durable cursor open failed'), { code: 'ecpan-cursor-store-invalid' });
  const { bot, provider } = await mountFakeProvider(t, {
    cursorStore: tracked.store,
    startError,
  });
  assert.equal(provider.startCalls, 1);
  assert.equal(provider.closeCalls, 1);
  assert.equal(tracked.closeCalls, 1);
  assert.equal(bot.provider, null);
  assert.equal(bot.cursorStore, null);
  assert.equal(bot.selfId, '');
  assert.equal(bot.status, Status.OFFLINE);
  assert.strictEqual(bot.error, startError);
});

test('default adapter storage path opens the official storageDomain and closes it on disconnect', async () => {
  const ctx = new Context();
  const domain = {
    table(name) {
      assert.equal(name, 'cursors');
      return { entries: () => [][Symbol.iterator](), async put() {} };
    },
    closeCalls: 0,
    async close() { this.closeCalls += 1; },
  };
  let openCalls = 0;
  ctx.provide('storageDomain', {
    async open(spec) {
      openCalls += 1;
      assert.strictEqual(spec, ECPAN_CURSOR_DOMAIN);
      return domain;
    },
  });
  class TestEcpanAdapter extends EcpanAdapter {
    async createProvider(options) {
      this.fakeProvider = new FakeProvider(options, { accountId: 'official-account', displayName: 'Official Account' });
      return this.fakeProvider;
    }
  }
  try {
    await ctx.plugin(Satori);
    await ctx.plugin(TestEcpanAdapter, {
      appId: ecpanAppId(DEFAULT_ECPAN_OPTIONS.origin, 'official-account'),
      secret: createEcpanSecret('official-account'),
      ...DEFAULT_ECPAN_OPTIONS,
    });
    const bot = ctx.bots.find(candidate => candidate instanceof TestEcpanAdapter);
    assert.ok(bot);
    assert.equal(openCalls, 1);
    assert.ok(bot.provider.options.cursorStore);
    await bot.disconnect();
    assert.equal(domain.closeCalls, 1);
    assert.equal(bot.cursorStore, null);
  } finally {
    await ctx.fiber.dispose();
  }
});
