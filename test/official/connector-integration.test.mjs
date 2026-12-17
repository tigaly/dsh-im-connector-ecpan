import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { Satori } from '@deepseek-ai/cordis-plugin-im-core';
import { ImConnector } from '@deepseek-ai/dsh-im-connector';
import { createEcpanSecret, ecpanAppId } from '../../src/official/identity.mjs';
import { DEFAULT_ECPAN_OPTIONS, resolveEcpanOptions } from '../../src/official/options.mjs';
import { createEcpanPlatform } from '../../src/official/platform.mjs';

test('real ImConnector provisions disabled bot, stores secret and runs readiness check', async (t) => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const bots = new Map();
  const credentials = new Map();
  const sources = new Map();
  const table = {
    entries: () => bots.entries(),
    async put(key, value) { bots.set(key, structuredClone(value)); },
    async delete(key) { bots.delete(key); },
  };
  ctx.provide('im', {
    sources: {
      check(source) {
        assert.ok(source.id && source.bot);
      },
      provide(source) {
        sources.set(source.id, source);
        return () => { sources.delete(source.id); };
      },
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
  await ctx.plugin(ImConnector);
  const accountId = 'connector-account-1';
  const platform = createEcpanPlatform({
    inspectAccount: async () => ({ accountId, displayName: 'Connector Account' }),
  });
  await ctx.plugin({
    name: 'ecpan-test-registration',
    inject: ['imConnector'],
    apply(context) {
      return context.effect(() => context.imConnector.registerPlatform(platform));
    },
  });
  assert.deepEqual(ctx.imConnector.platforms(), ['ecpan']);
  const bot = await ctx.imConnector.provision({
    platform: 'ecpan',
    label: 'Disabled local Ecpan',
    options: {},
    enabled: false,
    admitOwner: false,
    access: { chats: [], users: [], writable: false },
    interaction: {
      notify() {},
      async prompt() { throw new Error('local provisioning cannot prompt'); },
    },
  });
  assert.equal(bot.appId, ecpanAppId(DEFAULT_ECPAN_OPTIONS.origin, accountId));
  assert.equal(bot.satoriId, `ecpan:${bot.appId}`);
  assert.equal('owner' in bot, false);
  assert.deepEqual(bot.access.users, []);
  assert.deepEqual(ctx.imConnector.state(bot.id), { kind: 'stopped' });
  assert.equal(ctx.bots.length, 0, 'disabled provisioning must not connect a provider');
  const storedSecret = credentials.get(`im-connector/${bot.id}`)?.payload?.secret;
  assert.equal(storedSecret, createEcpanSecret(accountId));
  assert.equal('secret' in bot, false);
  assert.equal('accountId' in bot.options, false);
  assert.deepEqual(await ctx.imConnector.check(bot.id), { kind: 'ready' });
  assert.equal(bots.size, 1);
  assert.equal(sources.size, 0, 'a disabled bot deliberately provides no admission rule');
  const adapterConfig = platform.adapterConfig(bot, resolveEcpanOptions(bot.options), storedSecret);
  assert.equal(adapterConfig.secret, storedSecret);
});
