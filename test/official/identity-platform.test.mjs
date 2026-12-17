import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Context } from '@deepseek-ai/cordis';
import * as officialPlugin from '../../src/official/index.mjs';
import {
  createEcpanSecret,
  ecpanAppId,
  parseEcpanSecret,
} from '../../src/official/identity.mjs';
import { DEFAULT_ECPAN_OPTIONS, resolveEcpanOptions } from '../../src/official/options.mjs';
import { createEcpanPlatform } from '../../src/official/platform.mjs';

const accountId = 'account-identity-1';
const origin = DEFAULT_ECPAN_OPTIONS.origin;

function provisionSession(options = resolveEcpanOptions({})) {
  return {
    options,
    label: 'Local Ecpan',
    signal: new AbortController().signal,
    notify() {},
    async prompt() { throw new Error('Ecpan local provisioning must not prompt'); },
  };
}

test('appId hashes origin + NUL + accountId and secret is strict versioned JSON', () => {
  const digest = createHash('sha256').update(`${origin}\0${accountId}`).digest('hex').slice(0, 24);
  const appId = ecpanAppId(origin, accountId);
  assert.equal(appId, `local-${digest}`);
  assert.equal(ecpanAppId(origin, 'another-account') === appId, false);
  assert.deepEqual(parseEcpanSecret(createEcpanSecret(accountId)), {
    version: 1,
    kind: 'ecpan-cdp-local',
    accountId,
  });
  for (const secret of [
    '', 'not-json', 'null', '[]', '{}',
    JSON.stringify({ version: 2, kind: 'ecpan-cdp-local', accountId }),
    JSON.stringify({ version: 1, kind: 'other', accountId }),
    JSON.stringify({ version: 1, kind: 'ecpan-cdp-local', accountId, cookie: 'secret' }),
  ]) {
    assert.throws(() => parseEcpanSecret(secret), error => error.code === 'ecpan-secret-invalid');
  }
});

test('options contain public scalar limits only and reject credentials or account ids', () => {
  assert.deepEqual(resolveEcpanOptions({}), DEFAULT_ECPAN_OPTIONS);
  assert.equal(resolveEcpanOptions({ origin: 'http://localhost:9222/' }).origin, 'http://localhost:9222');
  for (const options of [
    { secret: 'x' }, { cookie: 'x' }, { uid: 'x' }, { expectedAccountId: 'x' },
    { origin: 'https://example.com:9222' }, { origin: 'http://127.0.0.1:9222/debug' },
    { heartbeatIntervalMs: 1.5 }, { historyPageSize: 101 },
  ]) {
    assert.throws(() => resolveEcpanOptions(options));
  }
});

test('provision derives public identity and check verifies the same signed-in account', async () => {
  const calls = [];
  const platform = createEcpanPlatform({
    inspectAccount: async options => {
      calls.push(options);
      return { accountId, displayName: '测试账号' };
    },
  });
  const provisioned = await platform.provision(provisionSession());
  assert.equal(provisioned.appId, ecpanAppId(origin, accountId));
  assert.equal('owner' in provisioned, false);
  assert.deepEqual(parseEcpanSecret(provisioned.secret).accountId, accountId);
  assert.equal('accountId' in provisioned, false);
  const bot = {
    appId: provisioned.appId,
    owner: accountId,
  };
  assert.deepEqual(await platform.check(bot, resolveEcpanOptions({}), provisioned.secret, new AbortController().signal), {
    kind: 'ready',
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].origin, origin);
  assert.equal(calls[0].signal.aborted, false);

  const mismatch = createEcpanPlatform({
    inspectAccount: async () => ({ accountId: 'different-account', displayName: 'Other' }),
  });
  const checked = await mismatch.check(bot, resolveEcpanOptions({}), provisioned.secret, new AbortController().signal);
  assert.equal(checked.kind, 'incomplete');
  assert.equal(checked.issues[0].code, 'ecpan-account-mismatch');
});

test('check reports inspection failures as unknown and malformed identity as incomplete', async () => {
  const bot = { appId: ecpanAppId(origin, accountId), owner: accountId };
  const secret = createEcpanSecret(accountId);
  const unavailable = createEcpanPlatform({
    inspectAccount: async () => { throw new Error('loopback unavailable'); },
  });
  assert.deepEqual(
    await unavailable.check(bot, resolveEcpanOptions({}), secret, new AbortController().signal),
    { kind: 'unknown', error: 'loopback unavailable' },
  );
  const malformed = await unavailable.check(
    { ...bot, appId: 'local-000000000000000000000000' },
    resolveEcpanOptions({}), secret, new AbortController().signal,
  );
  assert.equal(malformed.kind, 'incomplete');
  assert.equal(malformed.issues[0].code, 'ecpan-identity-mismatch');
});

test('adapterConfig passes the JSON secret only to the Host adapter', () => {
  const platform = createEcpanPlatform();
  const appId = ecpanAppId(origin, accountId);
  const secret = createEcpanSecret(accountId);
  const config = platform.adapterConfig({ appId }, resolveEcpanOptions({}), secret);
  assert.equal(config.secret, secret);
  assert.equal(config.appId, appId);
  assert.equal('accountId' in config, false);
  assert.throws(
    () => platform.adapterConfig({ appId: 'local-000000000000000000000000' }, resolveEcpanOptions({}), secret),
    error => error.code === 'ecpan-identity-mismatch',
  );
});

test('official plugin registers ecpan through ctx.effect and withdraws on dispose', async (t) => {
  const ctx = new Context();
  const registered = [];
  let withdrawals = 0;
  ctx.provide('imConnector', {
    registerPlatform(platform) {
      registered.push(platform);
      return async () => { withdrawals += 1; };
    },
  });
  ctx.provide('http', {});
  await ctx.plugin(officialPlugin);
  t.after(() => ctx.fiber.dispose());
  assert.deepEqual(officialPlugin.inject, ['imConnector', 'http']);
  assert.equal(registered.length, 1);
  assert.equal(registered[0].id, 'ecpan');
  await ctx.fiber.dispose();
  assert.equal(withdrawals, 1);
});
