import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { Satori } from '@deepseek-ai/cordis-plugin-im-core';
import { ImConnector } from '@deepseek-ai/dsh-im-connector';
import { EcpanAdapter } from '../../src/official/adapter.mjs';
import {
  createEcpanClientService,
  ECPAN_CLIENT_CHANNEL_METHODS,
  ECPAN_CLIENT_CONTRACT_VERSION,
  ECPAN_CLIENT_PROVIDER_METHODS,
} from '../../src/official/client-service.mjs';
import { apply as applyEcpanConnector } from '../../src/official/index.mjs';
import { createEcpanSecret, ecpanAppId } from '../../src/official/identity.mjs';
import { DEFAULT_ECPAN_OPTIONS } from '../../src/official/options.mjs';
import { createEcpanProviderRegistry } from '../../src/official/provider-registry.mjs';
import { createMemoryCursorStore } from '../../src/provider/cursor-store.mjs';

const ACCOUNT_ID = 'account-1';
const BOT_ID = 'bot-0123456789ab';
const OTHER_BOT_ID = 'bot-ba9876543210';

/** Let the fan-out's microtask (`channel.onMessage()`) settle. */
function flush() {
  return new Promise((resolve) => { setImmediate(resolve); });
}

/**
 * The page channel, reduced to what the provider and the client service touch.
 *
 * `bindings` models the page-level `Runtime.addBinding`: the real channel
 * installs it once and reuses the subscription slot afterwards, so a second
 * binding can only appear if something opened a second connection or a second
 * page subscription.
 */
class FakeClientChannel {
  identityCalls = 0;
  supportCalls = 0;
  sessionCalls = 0;
  historyCalls = [];
  subscribeCalls = 0;
  bindings = 0;
  listeners = new Set();
  bindingInstalled = false;
  closeCalls = 0;
  sendCalls = [];
  imageCalls = [];
  fileCalls = [];
  userSearchCalls = [];
  groupSearchCalls = [];
  userInfoCalls = [];
  groupInfoCalls = [];
  resourceCalls = [];
  downloadCalls = [];
  sessionFindCalls = [];

  constructor({ accountId = ACCOUNT_ID, displayName = 'Local Account' } = {}) {
    this.identity = { userId: accountId, userName: displayName };
    this.sessions = [];
  }

  async readIdentity() {
    this.identityCalls += 1;
    return structuredClone(this.identity);
  }

  async isSupported() {
    this.supportCalls += 1;
    return true;
  }

  async getSessionList() {
    this.sessionCalls += 1;
    return structuredClone(this.sessions);
  }

  async getMessageList(options) {
    this.historyCalls.push({ ...options });
    return { bEnd: true, msgList: [] };
  }

  async findSession(chatId) {
    this.sessionFindCalls.push(chatId);
    return { chatId, chatName: '联系人' };
  }

  async onMessage(listener) {
    this.subscribeCalls += 1;
    if (!this.bindingInstalled) {
      this.bindingInstalled = true;
      this.bindings += 1;
    }
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async sendText(options) {
    this.sendCalls.push({ ...options });
    return { messageId: 'sent-1', providerMessageIds: ['sent-1'], verifiedInHistory: true };
  }

  async sendImage(options) {
    this.imageCalls.push({ ...options });
    return { messageId: 'image-1', providerMessageIds: ['image-1'], verifiedInHistory: true };
  }

  async sendFile(options) {
    this.fileCalls.push({ ...options });
    return { messageId: 'file-1', providerMessageIds: ['file-1'], verifiedInHistory: true };
  }

  async searchUsers(keyword) {
    this.userSearchCalls.push(keyword);
    return { users: [{ uid: '1001', name: '张三' }], hasMore: false };
  }

  async searchGroups(keyword) {
    this.groupSearchCalls.push(keyword);
    return { groups: [], hasMore: false };
  }

  async userInfo(uid) {
    this.userInfoCalls.push(uid);
    return { userId: uid, name: '张三' };
  }

  async groupInfo(groupId) {
    this.groupInfoCalls.push(groupId);
    return { groupId, groupName: '项目组' };
  }

  async readPageResource(url, options) {
    this.resourceCalls.push({ url, options });
    return { body: Uint8Array.of(1, 2, 3), mediaType: 'image/png' };
  }

  async downloadFile(options) {
    this.downloadCalls.push({ ...options });
    return { saved: true };
  }

  async close() {
    this.closeCalls += 1;
    this.listeners.clear();
  }

  async emit(raw) {
    for (const listener of [...this.listeners]) await listener(raw);
  }
}

/**
 * Mount the real adapter and the real provider over a fake page channel.
 *
 * The only thing replaced is `openChannel()`: everything between the adapter's
 * publication, the registry and the client service is production code, so a
 * second connection or a second binding would show up as an extra channel or an
 * extra `bindings` count.
 */
async function mountClient(t, { registry = createEcpanProviderRegistry(), accountId = ACCOUNT_ID } = {}) {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const channels = [];
  class TestAdapter extends EcpanAdapter {
    providerRegistry = registry;

    async openChannel() {
      const channel = new FakeClientChannel({ accountId });
      channels.push(channel);
      return channel;
    }

    async openCursorStore() {
      const memory = createMemoryCursorStore();
      return { load: () => memory.load(), save: (value) => memory.save(value), async close() {} };
    }
  }
  await ctx.plugin(Satori);
  await ctx.plugin(TestAdapter, {
    appId: ecpanAppId(DEFAULT_ECPAN_OPTIONS.origin, accountId),
    secret: createEcpanSecret(accountId),
    ...DEFAULT_ECPAN_OPTIONS,
  });
  const bot = ctx.bots.find((candidate) => candidate instanceof TestAdapter);
  if (!bot) throw new Error('fake Ecpan adapter did not mount');
  const channel = channels[0];
  if (!channel) throw new Error('the adapter did not open a channel');
  return { ctx, bot, channel, channels, registry };
}

function ecpanBot(id, satoriId) {
  return {
    id,
    platform: 'ecpan',
    label: 'Ecpan bot',
    appId: 'local-0123456789abcdef01234567',
    satoriId,
    options: {},
    enabled: true,
    access: { chats: [], users: [], writable: false },
    createdAt: 1,
    updatedAt: 1,
  };
}

function createConnector(bots) {
  return { list: () => bots, state: () => ({ kind: 'running' }) };
}

function createService({ registry, bots }) {
  return createEcpanClientService({
    registry,
    imConnector: createConnector(bots),
    logger: { warn() {} },
  });
}

// --------------------------------------------------------------------- reads

test('list() reports one connected instance with its own status', async (t) => {
  const { bot, registry } = await mountClient(t);
  const service = createService({ registry, bots: [ecpanBot(BOT_ID, bot.id)] });
  const listed = service.list();
  assert.equal(listed.length, 1);
  assert.deepEqual(Object.keys(listed[0]).sort(), ['botId', 'satoriId', 'status']);
  assert.equal(listed[0].botId, BOT_ID);
  assert.equal(listed[0].satoriId, bot.id);
  assert.deepEqual(listed[0].status, { ready: true, connectionState: 'connected', lastError: null });
});

test('list() only reports instances whose adapter published a provider', async (t) => {
  const { bot, registry } = await mountClient(t);
  const service = createService({
    registry,
    bots: [ecpanBot(BOT_ID, bot.id), ecpanBot(OTHER_BOT_ID, 'ecpan:local-never-connected')],
  });
  const listed = service.list();
  assert.deepEqual(listed.map((entry) => entry.botId), [BOT_ID]);
});

test('list() skips a published provider that no connector record maps to', async (t) => {
  const { bot, registry } = await mountClient(t);
  registry.register('ecpan:local-orphan', () => ({ status: () => ({ ready: true }) }));
  const service = createService({ registry, bots: [ecpanBot(BOT_ID, bot.id)] });
  assert.deepEqual(service.list().map((entry) => entry.botId), [BOT_ID]);
});

test('readiness is reported from the live provider, never invented', async (t) => {
  const { bot, registry } = await mountClient(t);
  const successor = {
    identity: { accountId: ACCOUNT_ID, displayName: 'Local Account' },
    status: () => ({ ready: false, connectionState: 'failed', lastError: 'bridge unavailable' }),
  };
  registry.register(bot.id, () => successor, () => new FakeClientChannel());
  const service = createService({ registry, bots: [ecpanBot(BOT_ID, bot.id)] });
  assert.deepEqual(service.list()[0].status, {
    ready: false, connectionState: 'failed', lastError: 'bridge unavailable',
  });
  assert.deepEqual(service.get(BOT_ID).status, {
    ready: false, connectionState: 'failed', lastError: 'bridge unavailable',
  });
  assert.equal(service.status().ready, 0);
  assert.deepEqual(service.status().bots, [{
    botId: BOT_ID, satoriId: bot.id, ready: false, connectionState: 'failed',
  }]);
});

test('a provider whose status getter throws reads as not ready', async (t) => {
  const { bot, registry } = await mountClient(t);
  registry.register(bot.id, () => ({
    identity: { accountId: ACCOUNT_ID, displayName: 'Local Account' },
    status() { throw new Error('torn down'); },
  }), () => null);
  const service = createService({ registry, bots: [ecpanBot(BOT_ID, bot.id)] });
  const entry = service.get(BOT_ID);
  assert.deepEqual(entry.status, { ready: false, connectionState: null, lastError: null });
  assert.equal(entry.channel, null, 'a missing channel handle is reported, never filled in');
});

test('get() returns the six documented fields over restricted handles', async (t) => {
  const { bot, channel, registry } = await mountClient(t);
  const service = createService({ registry, bots: [ecpanBot(BOT_ID, bot.id)] });
  const entry = service.get(BOT_ID);
  assert.deepEqual(Object.keys(entry).sort(),
    ['botId', 'channel', 'identity', 'provider', 'satoriId', 'status']);
  assert.equal(entry.satoriId, bot.id);
  const identity = entry.identity;
  const status = entry.status;
  assert.deepEqual(identity, { accountId: ACCOUNT_ID, displayName: 'Local Account' });
  assert.deepEqual(status, { ready: true, connectionState: 'connected', lastError: null });
  assert.notStrictEqual(entry.channel, channel, 'the raw channel must never be handed out');
  assert.notStrictEqual(entry.provider, bot.provider, 'the raw provider owns start/close');
  assert.strictEqual(service.get(BOT_ID).channel, entry.channel,
    'the same live channel keeps one stable facade');
});

test('get() returns null for unknown, non-ecpan and malformed bot ids', async (t) => {
  const { bot, registry } = await mountClient(t);
  const service = createService({
    registry,
    bots: [ecpanBot(BOT_ID, bot.id), { id: 'bot-other-platform', platform: 'discord', satoriId: 'discord:1' }],
  });
  assert.equal(service.get('bot-000000000000'), null);
  assert.equal(service.get('bot-other-platform'), null);
  assert.equal(service.get(''), null);
  assert.equal(service.get(42), null);
  assert.equal(service.get(undefined), null);
});

test('get() returns null for a listed bot that is not connected and never connects one', async (t) => {
  const { bot, channel, registry, channels } = await mountClient(t);
  const sessionCalls = channel.sessionCalls;
  const identityCalls = channel.identityCalls;
  const service = createService({ registry, bots: [ecpanBot(BOT_ID, 'ecpan:local-unconnected')] });
  assert.equal(service.get(BOT_ID), null);
  assert.deepEqual(service.list(), []);
  assert.equal(service.status().count, 0);
  assert.equal(channels.length, 1, 'reading a disconnected bot must not open a channel');
  assert.equal(channel.sessionCalls, sessionCalls);
  assert.equal(channel.identityCalls, identityCalls);
});

// -------------------------------------------------------------- restricted view

test('the channel handle forwards exactly the whitelisted methods', async (t) => {
  const { bot, channel, registry } = await mountClient(t);
  const service = createService({ registry, bots: [ecpanBot(BOT_ID, bot.id)] });
  const handle = service.get(BOT_ID).channel;
  assert.deepEqual([...ECPAN_CLIENT_CHANNEL_METHODS].sort(), [
    'downloadFile', 'findSession', 'getMessageList', 'getSessionList', 'groupInfo', 'isSupported',
    'readIdentity', 'readPageResource', 'searchGroups', 'searchUsers', 'sendFile', 'sendImage',
    'sendText', 'userInfo',
  ]);
  assert.deepEqual(await handle.readIdentity(), { userId: ACCOUNT_ID, userName: 'Local Account' });
  assert.equal(await handle.isSupported(), true);
  assert.deepEqual(await handle.groupInfo('g2002'), { groupId: 'g2002', groupName: '项目组' });
  assert.deepEqual(await handle.readPageResource('https://a/b.png', { maxBytes: 3 }), {
    body: Uint8Array.of(1, 2, 3), mediaType: 'image/png',
  });
  assert.deepEqual(await handle.downloadFile({ chatId: 'g2002', fileId: 'f1' }), { saved: true });
  assert.deepEqual(await handle.findSession('u1001'), { chatId: 'u1001', chatName: '联系人' });
  assert.deepEqual(await handle.getSessionList(), []);
  assert.deepEqual(await handle.getMessageList({ chatId: 'u1001', lastMsgId: '0', count: 5 }), {
    bEnd: true, msgList: [],
  });
  assert.deepEqual(await handle.searchUsers('张三'), {
    users: [{ uid: '1001', name: '张三' }], hasMore: false,
  });
  assert.deepEqual(await handle.searchGroups('项目'), { groups: [], hasMore: false });
  assert.deepEqual(await handle.userInfo('1001'), { userId: '1001', name: '张三' });
  assert.equal((await handle.sendText({ chatId: 'u1001', text: '你好' })).messageId, 'sent-1');
  assert.equal((await handle.sendImage({ chatId: 'u1001', filePath: 'a.png' })).messageId, 'image-1');
  assert.equal((await handle.sendFile({ chatId: 'u1001', filePath: 'a.pdf' })).messageId, 'file-1');
  // Arguments and `this` reach the live channel unchanged.
  assert.equal(channel.sessionFindCalls.at(-1), 'u1001');
  assert.equal(channel.sendCalls.at(-1).text, '你好');
  assert.equal(channel.userSearchCalls.at(-1), '张三');
  assert.equal(channel.groupSearchCalls.at(-1), '项目');
  assert.equal(channel.userInfoCalls.at(-1), '1001');
  assert.deepEqual(channel.historyCalls.at(-1).chatId, 'u1001');
  assert.equal(channel.imageCalls.length, 1);
  assert.equal(channel.fileCalls.length, 1);
});

test('other channel members read as undefined instead of leaking page state', async (t) => {
  const { bot, registry } = await mountClient(t);
  const service = createService({ registry, bots: [ecpanBot(BOT_ID, bot.id)] });
  const handle = service.get(BOT_ID).channel;
  for (const member of ['identity', 'target', 'groupToken', 'imageInfo', 'then', Symbol('x')]) {
    assert.equal(handle[member], undefined, `${String(member)} must not be reachable`);
  }
  assert.equal('sendText' in handle, true);
  assert.equal('identity' in handle, false);
  assert.deepEqual(Object.keys(handle).sort(), [...ECPAN_CLIENT_CHANNEL_METHODS].sort());
});

test('calling a lifecycle member of the channel fails with ecpan-client-forbidden', async (t) => {
  const { bot, channel, registry } = await mountClient(t);
  const service = createService({ registry, bots: [ecpanBot(BOT_ID, bot.id)] });
  const handle = service.get(BOT_ID).channel;
  for (const member of ['connect', 'start', 'stop', 'close', 'onMessage', 'addBinding']) {
    assert.equal(typeof handle[member], 'function');
    assert.throws(() => handle[member](), (error) => {
      assert.equal(error.code, 'ecpan-client-forbidden');
      assert.equal(error.member, member);
      return true;
    });
  }
  // Nothing reached the connection: the page is still bound to the adapter.
  assert.equal(channel.closeCalls, 0);
  assert.equal(channel.bindings, 1);
  assert.equal(channel.subscribeCalls, 1);
});

test('the handle is read-only', async (t) => {
  const { bot, registry } = await mountClient(t);
  const service = createService({ registry, bots: [ecpanBot(BOT_ID, bot.id)] });
  const handle = service.get(BOT_ID).channel;
  assert.throws(() => { handle.sendText = () => {}; },
    (error) => error.code === 'ecpan-client-forbidden');
  assert.throws(() => { delete handle.sendText; },
    (error) => error.code === 'ecpan-client-forbidden');
});

test('the provider handle exposes reads only, never a second send path', async (t) => {
  const { bot, registry } = await mountClient(t);
  const service = createService({ registry, bots: [ecpanBot(BOT_ID, bot.id)] });
  const handle = service.get(BOT_ID).provider;
  assert.deepEqual(Object.keys(handle).sort(),
    [...ECPAN_CLIENT_PROVIDER_METHODS, 'identity'].sort());
  assert.deepEqual(handle.identity, { accountId: ACCOUNT_ID, displayName: 'Local Account' });
  assert.deepEqual(await handle.listConversations(), []);
  // The read path reaches the live channel underneath: the provider's directory
  // search is the fake channel's `searchUsers`, not a second connection.
  assert.deepEqual(await handle.searchContacts({ query: '张三' }), {
    contacts: [{
      userId: '1001', kind: 'user', name: '张三', label: '张三', base: '张三',
      deptName: null, mobile: null,
    }],
    complete: true,
    hasMore: false,
  });
  for (const member of ['start', 'close', 'sendMessage', 'onMessage']) {
    assert.throws(() => handle[member](), (error) => error.code === 'ecpan-client-forbidden');
  }
  assert.equal(service.get(BOT_ID).provider.status, undefined,
    'status() is reported on the record, not as a second mutable view');
});

// --------------------------------------------------------------- subscription

test('subscribe() fans messages out and a cancel removes only its own listener', async (t) => {
  const { bot, channel, registry } = await mountClient(t);
  const service = createService({ registry, bots: [ecpanBot(BOT_ID, bot.id)] });
  const first = [];
  const second = [];
  const cancelFirst = service.subscribe(BOT_ID, (raw) => { first.push(raw); });
  const cancelSecond = service.subscribe(BOT_ID, (raw) => { second.push(raw); });
  await flush();
  assert.equal(channel.subscribeCalls, 2, 'the adapter subscribes once, the service once');
  assert.equal(channel.bindings, 1, 'one page binding for every consumer together');

  await channel.emit({ msgId: 'm1' });
  assert.deepEqual(first.map((raw) => raw.msgId), ['m1']);
  assert.deepEqual(second.map((raw) => raw.msgId), ['m1']);

  cancelFirst();
  cancelFirst(); // idempotent
  assert.equal(channel.listeners.size, 2, 'the adapter listener and the fan-out remain');
  await channel.emit({ msgId: 'm2' });
  assert.deepEqual(first.map((raw) => raw.msgId), ['m1']);
  assert.deepEqual(second.map((raw) => raw.msgId), ['m1', 'm2']);

  cancelSecond();
  await flush();
  assert.equal(channel.listeners.size, 1, 'the last cancel releases the shared subscription');
  assert.equal(channel.closeCalls, 0, 'a consumer must never close the shared channel');
});

test('a later subscriber re-installs the subscription without a second page binding', async (t) => {
  const { bot, channel, registry } = await mountClient(t);
  const service = createService({ registry, bots: [ecpanBot(BOT_ID, bot.id)] });
  const seen = [];
  const cancel = service.subscribe(BOT_ID, (raw) => { seen.push(raw.msgId); });
  await flush();
  cancel();
  await flush();
  const again = service.subscribe(BOT_ID, (raw) => { seen.push(raw.msgId); });
  await flush();
  assert.equal(channel.subscribeCalls, 3, 'the adapter once and once per subscription lifetime');
  assert.equal(channel.bindings, 1, 'no second Runtime.addBinding');
  await channel.emit({ msgId: 'm3' });
  again();
  assert.deepEqual(seen, ['m3']);
});

test('each subscribe() call is an independent subscription', async (t) => {
  const { bot, channel, registry } = await mountClient(t);
  const service = createService({ registry, bots: [ecpanBot(BOT_ID, bot.id)] });
  const seen = [];
  const listener = (raw) => { seen.push(raw.msgId); };
  const cancelFirst = service.subscribe(BOT_ID, listener);
  service.subscribe(BOT_ID, listener);
  await flush();
  await channel.emit({ msgId: 'm7' });
  assert.deepEqual(seen, ['m7', 'm7'], 'two subscriptions deliver twice');
  cancelFirst();
  await channel.emit({ msgId: 'm8' });
  assert.deepEqual(seen, ['m7', 'm7', 'm8'], 'cancelling one keeps the other');
});

test('a throwing or rejecting subscriber never reaches the channel listener', async (t) => {
  const { bot, channel, registry } = await mountClient(t);
  const service = createService({ registry, bots: [ecpanBot(BOT_ID, bot.id)] });
  const seen = [];
  service.subscribe(BOT_ID, () => { throw new Error('subscriber exploded'); });
  service.subscribe(BOT_ID, async () => { throw new Error('async subscriber exploded'); });
  service.subscribe(BOT_ID, (raw) => { seen.push(raw.msgId); });
  await flush();
  await channel.emit({ msgId: 'm4' });
  assert.deepEqual(seen, ['m4']);
});

test('subscribe() refuses unknown and disconnected bots instead of going silent', async (t) => {
  const { bot, registry, channels } = await mountClient(t);
  const service = createService({
    registry,
    bots: [ecpanBot(BOT_ID, 'ecpan:local-unconnected')],
  });
  assert.throws(() => service.subscribe('bot-000000000000', () => {}),
    (error) => error.code === 'ecpan-client-unknown-bot');
  assert.throws(() => service.subscribe('not a bot id', () => {}),
    (error) => error.code === 'ecpan-client-unknown-bot');
  assert.throws(() => service.subscribe(BOT_ID, () => {}),
    (error) => error.code === 'ecpan-client-unavailable');
  assert.throws(() => service.subscribe(BOT_ID, null), TypeError);
  assert.equal(channels.length, 1);
  assert.equal(service.list().length, 0);
  void bot;
});

test('a connected bot is subscribable and a subscriber that never cancels keeps working', async (t) => {
  const { bot, channel, registry } = await mountClient(t);
  const service = createService({ registry, bots: [ecpanBot(BOT_ID, bot.id)] });
  const seen = [];
  service.subscribe(BOT_ID, (raw) => { seen.push(raw.msgId); });
  await flush();
  await channel.emit({ msgId: 'm5' });
  await channel.emit({ msgId: 'm6' });
  assert.deepEqual(seen, ['m5', 'm6']);
});

// ------------------------------------------------------------- disconnect / lifecycle

test('an adapter disconnect removes the instance from get(), list() and subscribe()', async (t) => {
  const { bot, channel, registry } = await mountClient(t);
  const service = createService({ registry, bots: [ecpanBot(BOT_ID, bot.id)] });
  const seen = [];
  service.subscribe(BOT_ID, (raw) => { seen.push(raw.msgId); });
  await flush();
  assert.ok(service.get(BOT_ID));

  await bot.disconnect();

  assert.equal(service.get(BOT_ID), null);
  assert.deepEqual(service.list(), []);
  assert.deepEqual(service.status(), {
    contractVersion: ECPAN_CLIENT_CONTRACT_VERSION, count: 0, ready: 0, bots: [],
  });
  assert.throws(() => service.subscribe(BOT_ID, () => {}),
    (error) => error.code === 'ecpan-client-unavailable');
  assert.equal(channel.closeCalls, 1, 'the adapter closed the channel, not the service');
  await channel.emit({ msgId: 'after-disconnect' });
  assert.deepEqual(seen, [], 'a disconnected channel delivers nothing more');
});

test('the channel publication is withdrawn identity-checked', async (t) => {
  const { bot, registry } = await mountClient(t);
  const successorChannel = new FakeClientChannel();
  const successorProvider = { status: () => ({ ready: true }), identity: { accountId: 'a', displayName: 'A' } };
  registry.register(bot.id, () => successorProvider, () => successorChannel);
  await bot.disconnect();
  assert.strictEqual(registry.get(bot.id), successorProvider,
    'an in-flight teardown must not delete a newer instance');
  assert.strictEqual(registry.channel(bot.id), successorChannel);
});

test('the service never opens a CDP connection or a page binding of its own', async (t) => {
  const { bot, channel, registry, channels } = await mountClient(t);
  const sessionCalls = channel.sessionCalls;
  const identityCalls = channel.identityCalls;
  const service = createService({ registry, bots: [ecpanBot(BOT_ID, bot.id)] });

  for (let round = 0; round < 3; round += 1) {
    service.list();
    service.status();
    service.get(BOT_ID);
    service.get(OTHER_BOT_ID);
  }
  // Reading the published state drives no page traffic: `get`/`list`/`status`
  // report what the adapter already knows.
  assert.equal(channel.sessionCalls, sessionCalls, 'get/list/status never reload sessions');
  assert.equal(channel.identityCalls, identityCalls, 'get/list/status never re-read the identity');

  // Only explicit whitelisted calls reach the one live channel.
  const entry = service.get(BOT_ID);
  await entry.channel.readIdentity();
  await entry.provider.listConversations();
  assert.equal(channel.identityCalls, identityCalls + 1);
  assert.equal(channel.sessionCalls, sessionCalls + 1);

  const cancel = service.subscribe(BOT_ID, () => {});
  await flush();
  service.subscribe(BOT_ID, () => {});
  await flush();
  cancel();

  assert.equal(channels.length, 1, 'exactly the one channel the adapter opened');
  assert.equal(channel.closeCalls, 0);
  assert.equal(channel.bindings, 1);
});

test('close() releases the subscriptions and refuses further use without closing the channel', async (t) => {
  const { bot, channel, registry } = await mountClient(t);
  const service = createService({ registry, bots: [ecpanBot(BOT_ID, bot.id)] });
  service.subscribe(BOT_ID, () => {});
  await flush();
  assert.equal(channel.listeners.size, 2);
  service.close();
  assert.equal(channel.listeners.size, 1, 'only the adapter listener remains');
  assert.equal(channel.closeCalls, 0);
  assert.equal(service.get(BOT_ID), null);
  assert.deepEqual(service.list(), []);
  assert.throws(() => service.subscribe(BOT_ID, () => {}),
    (error) => error.code === 'ecpan-client-unavailable');
});

test('the plugin publishes ctx.ecpanClient next to ctx.ecpanMessaging and withdraws it', async (t) => {
  const ctx = new Context();
  const storageDomain = createFakeStorageDomain();
  ctx.provide('im', { outputs: { register: () => () => {} }, sessions: {} });
  ctx.provide('storageDomain', storageDomain);
  ctx.provide('http', {});
  ctx.provide('credentials', {
    async readRecord() { return undefined; },
    async modifyRecord(_key, update) { return update(undefined); },
    async deleteRecord() {},
  });
  await ctx.plugin(Satori);
  await ctx.plugin(ImConnector);
  const fiber = await ctx.plugin({
    name: 'ecpan-connector-under-test',
    inject: ['imConnector', 'http'],
    apply: applyEcpanConnector,
  });
  t.after(() => ctx.fiber.dispose());
  const client = ctx.get('ecpanClient');
  assert.ok(client, 'the plugin must publish ctx.ecpanClient');
  assert.equal(client.contractVersion, ECPAN_CLIENT_CONTRACT_VERSION);
  assert.deepEqual(client.list(), []);
  assert.deepEqual(client.status(), {
    contractVersion: ECPAN_CLIENT_CONTRACT_VERSION, count: 0, ready: 0, bots: [],
  });
  assert.ok(ctx.get('ecpanMessaging'), 'ecpanMessaging must stay published');
  await fiber.dispose();
  assert.equal(ctx.get('ecpanClient'), undefined, 'disposing the plugin must withdraw the service');
  assert.equal(ctx.get('ecpanMessaging'), undefined);
});

/** The official storageDomain form, reduced to the surface this package uses. */
function createFakeStorageDomain() {
  const opens = [];
  const domains = new Map();
  return {
    opens,
    domains,
    async open(spec) {
      const existing = domains.get(spec.name);
      if (existing) {
        existing.closed = false;
        return existing;
      }
      const tables = new Map();
      const domain = {
        spec,
        closed: false,
        table(name) {
          if (!spec.tables[name]) throw new Error(`unknown table ${name}`);
          if (!tables.has(name)) tables.set(name, createTable(spec.tables[name].valueSchema));
          return tables.get(name);
        },
        async close() { domain.closed = true; },
      };
      opens.push(domain);
      domains.set(spec.name, domain);
      return domain;
    },
  };
}

function createTable(schema) {
  const records = new Map();
  return {
    records,
    get: (key) => records.get(key),
    keys: () => records.keys(),
    entries: () => records.entries(),
    async put(key, value) {
      if (!/^[a-zA-Z0-9_-]+$/u.test(key)) throw new Error(`invalid record key ${key}`);
      records.set(key, structuredClone(schema.parse(value)));
    },
    async delete(key) {
      return records.delete(key);
    },
  };
}
