import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { Satori } from '@deepseek-ai/cordis-plugin-im-core';
import { ImConnectorError } from '@deepseek-ai/dsh-im-connector';
import { SafeImConnector } from '../../src/official/safe-connector.mjs';
import { createEcpanSecret, ecpanAppId, parseEcpanSecret } from '../../src/official/identity.mjs';
import { DEFAULT_ECPAN_OPTIONS } from '../../src/official/options.mjs';
import { createEcpanPlatform } from '../../src/official/platform.mjs';

const accountId = 'safe-connector-account';
const interaction = {
  notify() {},
  async prompt() { throw new Error('Ecpan local provisioning must not prompt'); },
};
const noopAdapter = { name: 'safe-connector-noop-adapter', apply() {} };

async function createHarness(t) {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const bots = new Map();
  const credentials = new Map();
  const sources = new Map();
  let inspections = 0;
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
  await ctx.plugin(SafeImConnector);

  // Keep the real Ecpan provisioning/check logic, but never allow a regression
  // in the enabled safeguard to instantiate the real CDP adapter in this test.
  const ecpan = {
    ...createEcpanPlatform({
      inspectAccount: async () => {
        inspections += 1;
        return { accountId, displayName: 'Safe Connector Account' };
      },
    }),
    adapter: noopAdapter,
  };
  const other = {
    id: 'other',
    options: value => value,
    adapter: noopAdapter,
    satoriId: appId => `other:${appId}`,
    adapterConfig: () => ({}),
    async provision() {
      return {
        appId: 'other-provisioned-app',
        secret: 'other-provisioned-secret',
        owner: 'other-provision-owner',
        options: { learned: true },
      };
    },
  };
  await ctx.plugin({
    name: 'safe-connector-test-platforms',
    inject: ['imConnector'],
    apply(context) {
      return context.effect(() => {
        const withdrawEcpan = context.imConnector.registerPlatform(ecpan);
        const withdrawOther = context.imConnector.registerPlatform(other);
        return async () => {
          await withdrawOther();
          await withdrawEcpan();
        };
      });
    },
  });
  return {
    connector: ctx.imConnector,
    bots,
    credentials,
    sources,
    inspectionCount: () => inspections,
  };
}

function assertConfiguration(error) {
  assert.ok(error instanceof ImConnectorError);
  assert.equal(error.name, 'ImConnectorError');
  assert.equal(error.code, 'configuration');
  assert.match(error.message, /access\.chats/);
  return true;
}

test('direct ecpan create cannot retain owner, enabled default, sender or chat bypasses', async (t) => {
  const { connector, bots, credentials, sources } = await createHarness(t);
  const dispatch = {
    agentPreset: 'default', provider: 'test-provider', model: 'test-model', cwd: 'D:\\pi',
  };
  const input = {
    platform: 'ecpan',
    label: 'Direct safe create',
    appId: 'direct-safe-app',
    secret: 'direct-safe-secret',
    owner: 'raw-owner',
    access: {
      chats: [' u123 ', 'g456', 'u123'],
      users: ['raw-owner', 'attacker'],
      writable: false,
      dispatch,
    },
  };
  const bot = await connector.create(input);
  assert.equal(bot.enabled, false, 'the official enabled=true default must be overridden');
  assert.equal('owner' in bot, false);
  assert.deepEqual(bot.access, {
    chats: ['u123', 'g456'], users: [], writable: false, dispatch,
  });
  assert.deepEqual(connector.state(bot.id), { kind: 'stopped' });
  assert.equal(sources.size, 0);
  assert.equal(bots.size, 1);
  assert.equal(credentials.get(`im-connector/${bot.id}`)?.payload?.secret, 'direct-safe-secret');
  assert.equal('enabled' in input, false, 'the caller input must not be mutated');
  assert.equal(input.owner, 'raw-owner');
  assert.deepEqual(input.access.chats, [' u123 ', 'g456', 'u123']);
  assert.deepEqual(input.access.users, ['raw-owner', 'attacker']);
});

test('ecpan provision strips admission bypasses and never exposes the provisioned owner', async (t) => {
  const { connector, credentials, sources, inspectionCount } = await createHarness(t);
  const request = {
    platform: 'ecpan',
    label: 'Provisioned safe bot',
    options: {},
    enabled: true,
    admitOwner: true,
    access: {
      chats: ['u123', 'g456', 'u123'],
      users: ['attacker'],
      writable: true,
      dispatch: {
        agentPreset: 'default', provider: 'test-provider', model: 'test-model', cwd: 'D:\\pi',
      },
    },
    interaction,
  };
  const bot = await connector.provision(request);
  assert.equal(bot.enabled, false);
  assert.equal(bot.appId, ecpanAppId(DEFAULT_ECPAN_OPTIONS.origin, accountId));
  assert.equal('owner' in bot, false);
  assert.equal(JSON.stringify(bot).includes(accountId), false);
  assert.deepEqual(bot.access.chats, ['u123', 'g456']);
  assert.deepEqual(bot.access.users, []);
  assert.equal(bot.access.writable, true);
  assert.deepEqual(bot.access.dispatch, request.access.dispatch);
  assert.equal(request.enabled, true, 'the caller request must not be mutated');
  assert.equal(request.admitOwner, true);
  assert.deepEqual(request.access.users, ['attacker']);
  assert.equal(sources.size, 0);
  const secret = credentials.get(`im-connector/${bot.id}`)?.payload?.secret;
  assert.equal(secret, createEcpanSecret(accountId));
  assert.equal(parseEcpanSecret(secret).accountId, accountId);
  assert.deepEqual(await connector.check(bot.id), { kind: 'ready' });
  assert.equal(inspectionCount(), 2);
});

test('both official mutation paths reject empty and invalid ecpan chat allowlists', async (t) => {
  const { connector, bots, credentials, sources, inspectionCount } = await createHarness(t);
  const invalidAccess = [
    null,
    {},
    { chats: null, users: [], writable: true },
    { chats: [], users: [], writable: true },
    ...[
      [''], [' '], ['u'], ['g'], ['U123'], ['x123'], ['u 123'], ['g/123'],
      ['u<script>'], ['u123,,g456'], ['u123\n\ng456'], ['u123', 42],
      [`u${'1'.repeat(128)}`], Array(1),
    ].map(chats => ({ chats, users: ['attacker'], writable: true })),
  ];
  for (const [index, access] of invalidAccess.entries()) {
    await assert.rejects(connector.create({
      platform: 'ecpan',
      label: `Invalid create ${index}`,
      appId: `invalid-create-${index}`,
      secret: 'must-not-be-stored',
      owner: 'must-not-be-stored',
      enabled: true,
      access,
    }), assertConfiguration);
    await assert.rejects(connector.provision({
      platform: 'ecpan',
      label: `Invalid provision ${index}`,
      enabled: true,
      admitOwner: true,
      access,
      interaction,
    }), assertConfiguration);
  }
  assert.equal(bots.size, 0);
  assert.equal(credentials.size, 0);
  assert.equal(sources.size, 0);
  assert.equal(inspectionCount(), 0, 'invalid provisioning must fail before account inspection');
});

test('non-ecpan create and provision delegate without changing official behavior', async (t) => {
  const { connector } = await createHarness(t);
  const created = await connector.create({
    platform: 'other',
    label: 'Other direct bot',
    appId: 'other-direct-app',
    secret: 'other-direct-secret',
    owner: 'other-direct-owner',
    access: { chats: [], users: [], writable: false },
  });
  assert.equal(created.enabled, true, 'the official default remains enabled');
  assert.equal(created.owner, 'other-direct-owner');
  assert.deepEqual(created.access, { chats: [], users: [], writable: false });
  assert.equal(connector.state(created.id).kind, 'running');

  const provisioned = await connector.provision({
    platform: 'other',
    label: 'Other provisioned bot',
    options: { requested: true },
    admitOwner: true,
    access: { chats: [], users: [], writable: true },
    interaction,
  });
  assert.equal(provisioned.enabled, true);
  assert.equal(provisioned.owner, 'other-provision-owner');
  assert.deepEqual(provisioned.access.users, ['other-provision-owner']);
  assert.deepEqual(provisioned.options, { requested: true, learned: true });
  assert.equal(connector.state(provisioned.id).kind, 'running');
});

async function createSafeEcpanBot(connector) {
  return connector.create({
    platform: 'ecpan',
    label: 'Update target',
    appId: 'update-target-app',
    secret: 'update-target-secret',
    enabled: false,
    access: { chats: ['u123'], users: [], writable: false },
  });
}

test('ecpan update cannot widen admission and re-applies the chat safeguard', async (t) => {
  const { connector, sources } = await createHarness(t);
  const bot = await createSafeEcpanBot(connector);

  // The Bots page "anyone" option sends an empty list; it must be refused
  // instead of turning the bot into "admit every chat".
  await assert.rejects(connector.update(bot.id, {
    access: { chats: [], users: [], writable: true },
  }), assertConfiguration);
  assert.deepEqual(connector.get(bot.id).access, { chats: ['u123'], users: [], writable: false });
  assert.equal(sources.size, 0, 'a rejected update must not provide a source rule');

  // A legitimate update still cannot smuggle sender bypasses or duplicates.
  const updated = await connector.update(bot.id, {
    access: { chats: [' u777 ', 'g888', 'u777'], users: ['attacker'], writable: true },
  });
  assert.deepEqual(updated.access, {
    chats: ['u777', 'g888'], users: [], writable: true,
  });

  // A label-only update keeps the stored access untouched.
  const relabeled = await connector.update(bot.id, { label: 'Renamed bot' });
  assert.equal(relabeled.label, 'Renamed bot');
  assert.deepEqual(relabeled.access, updated.access);
});

test('ecpan update fails closed when the stored access is already unsafe', async (t) => {
  const { connector, sources } = await createHarness(t);
  const bot = await createSafeEcpanBot(connector);
  // Simulate a record written before the update safeguard existed.
  bot.access = { chats: [], users: [], writable: true };

  await assert.rejects(connector.update(bot.id, { label: 'Still unsafe' }), assertConfiguration);
  assert.equal(connector.get(bot.id).label, 'Update target');
  assert.equal(sources.size, 0);
});

test('non-ecpan update delegates without changing official behavior', async (t) => {
  const { connector } = await createHarness(t);
  const created = await connector.create({
    platform: 'other',
    label: 'Other update target',
    appId: 'other-update-app',
    secret: 'other-update-secret',
    access: { chats: [], users: [], writable: false },
  });
  const updated = await connector.update(created.id, {
    label: 'Other renamed',
    access: { chats: [], users: [], writable: true },
  });
  assert.equal(updated.label, 'Other renamed');
  assert.deepEqual(updated.access, { chats: [], users: [], writable: true });
});
