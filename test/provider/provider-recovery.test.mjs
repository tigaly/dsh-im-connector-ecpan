import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createEcpanProvider } from '../../src/provider/index.mjs';
import { createMemoryCursorStore } from '../../src/provider/cursor-store.mjs';
import { BOT_ID, CHAT_ID, FakeChannel, deferred, raw, session } from './fake-channel.mjs';

const logger = { warn() {}, error() {} };

async function waitFor(predicate, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for fake recovery condition');
    await delay(2);
  }
}

function mount(t, channel, cursorStore, options = {}) {
  const provider = createEcpanProvider({
    expectedAccountId: BOT_ID,
    heartbeatIntervalMs: 60_000,
    logger,
    cursorStore,
    channelFactory: async () => channel,
    ...options,
  });
  t.after(() => provider.close());
  return provider;
}

async function cursor(store, chatId = CHAT_ID) {
  return (await store.load()).find(record => record.chatId === chatId);
}

test('latest persists its baseline and a later account generation resumes downtime without replaying it', async (t) => {
  const store = createMemoryCursorStore();
  const firstChannel = new FakeChannel();
  const first = mount(t, firstChannel, store);
  const firstStatus = await first.start();
  assert.deepEqual(await cursor(store), {
    chatId: CHAT_ID, messageId: 'm0', sentAt: 0, baselineOnly: true,
  });
  assert.equal(firstChannel.historyCalls.length, 0);
  await first.close();

  const received = [];
  const secondChannel = new FakeChannel({ sessions: [session('m2')] });
  secondChannel.addHistory('m0', {
    bEnd: true,
    msgList: [raw('m2', { sendTime: 2_000 }), raw('m1', { sendTime: 1_500 })],
  });
  const second = mount(t, secondChannel, store, {
    onMessage: async message => { received.push(message.messageId); },
  });
  const secondStatus = await second.start();
  assert.ok(secondStatus.accountGeneration > firstStatus.accountGeneration);
  assert.deepEqual(received, ['m1', 'm2']);
  assert.deepEqual(secondChannel.historyCalls.map(call => [call.lastMsgId, call.forward]), [['m0', true]]);
  assert.equal((await cursor(store)).messageId, 'm2');
  assert.equal((await cursor(store)).baselineOnly, false);
  await second.close();

  const thirdChannel = new FakeChannel({ sessions: [session('m2')] });
  const third = mount(t, thirdChannel, store, {
    onMessage: async message => { received.push(`unexpected:${message.messageId}`); },
  });
  await third.start();
  await thirdChannel.emit(raw('m2', { sendTime: 2_000 }));
  assert.deepEqual(received, ['m1', 'm2']);
  assert.equal(thirdChannel.historyCalls.length, 0);
});

test('startup also resumes an existing durable cursor instead of replacing it with the startup boundary', async (t) => {
  const store = createMemoryCursorStore([
    { chatId: CHAT_ID, messageId: 'm0', sentAt: 500, baselineOnly: true },
  ]);
  const received = [];
  const channel = new FakeChannel({ sessions: [session('m2')] });
  channel.addHistory('m0', {
    bEnd: true,
    msgList: [raw('m2', { sendTime: 2_000 }), raw('m1', { sendTime: 1_500 })],
  });
  const provider = mount(t, channel, store, {
    baseline: 'startup',
    clock: { now: () => 10_000 },
    onMessage: async message => { received.push(message.messageId); },
  });
  await provider.start();
  assert.deepEqual(received, ['m1', 'm2']);
  assert.deepEqual(channel.historyCalls.map(call => [call.lastMsgId, call.forward]), [['m0', true]]);
  assert.equal((await cursor(store)).messageId, 'm2');
});

test('startup persists baselineOnly records before advancing and a baseline write failure aborts startup', async (t) => {
  const memory = createMemoryCursorStore();
  const writes = [];
  const store = {
    load: () => memory.load(),
    async save(value) {
      writes.push({ ...value });
      if (value.baselineOnly) throw new Error('baseline durable write failed');
      return memory.save(value);
    },
  };
  const received = [];
  const channel = new FakeChannel({ sessions: [session('fresh')] });
  channel.addHistory(0, {
    bEnd: true,
    msgList: [raw('fresh', { sendTime: 10_100 }), raw('old', { sendTime: 8_000 })],
  }, { forward: false });
  const provider = mount(t, channel, store, {
    baseline: 'startup',
    clock: { now: () => 10_000 },
    onMessage: async message => { received.push(message.messageId); },
  });
  await assert.rejects(provider.start(), /baseline durable write failed/);
  assert.deepEqual(writes, [
    { chatId: CHAT_ID, messageId: 'old', sentAt: 8_000, baselineOnly: true },
  ]);
  assert.deepEqual(received, [], 'fresh intake must not run after its preceding baseline could not persist');
  assert.equal(await cursor(memory), undefined);
  assert.equal(provider.status().ready, false);
  assert.equal(provider.status().connectionState, 'failed');
  assert.equal(channel.closeCalls, 1);
});

test('a refused history read leaves the provider online and is retried later', async (t) => {
  // An anchored chat is the case that overlaps production: startup catch-up
  // pages forward from the stored cursor, and the Cloud Space client refuses
  // that call for a chat it has not loaded yet.
  const store = createMemoryCursorStore([
    { chatId: CHAT_ID, messageId: 'm0', sentAt: 500, baselineOnly: true },
  ]);
  const received = [];
  const channel = new FakeChannel({ sessions: [session('m2')] });
  let refuse = true;
  channel.historyHandler = async () => {
    if (refuse) {
      const error = new Error('chat/getMessageListByChatId 未返回有效的历史消息列表；客户端结构可能已变化。');
      error.code = 'ecpan-history-invalid';
      throw error;
    }
    return {
      bEnd: true,
      msgList: [raw('m2', { sendTime: 2_000 }), raw('m1', { sendTime: 1_500 })],
    };
  };
  const provider = mount(t, channel, store, {
    onMessage: async message => { received.push(message.messageId); },
  });

  // The client refuses to page this chat. One refused chat must not take the
  // whole provider down: the bot stays online, the failure is reported, and the
  // heartbeat retries it.
  const status = await provider.start();
  assert.equal(status.ready, true);
  assert.equal(status.connectionState, 'connected');
  assert.equal(status.lastOperation, 'message.sync');
  assert.match(status.lastError, /未返回有效的历史消息列表/);
  assert.deepEqual(received, []);
  assert.equal((await cursor(store)).messageId, 'm0');

  refuse = false;
  await channel.emit(raw('m2', { sendTime: 2_000 }));
  await waitFor(() => received.length >= 2);
  assert.deepEqual(received, ['m1', 'm2']);
  assert.equal((await cursor(store)).messageId, 'm2');
});

test('a runtime cursor write failure keeps the old anchor and redelivers before later messages', async (t) => {
  const memory = createMemoryCursorStore();
  let failNext = false;
  const store = {
    load: () => memory.load(),
    async save(value) {
      if (failNext && value.messageId === 'm1') {
        failNext = false;
        throw new Error('cursor medium rejected the write');
      }
      return memory.save(value);
    },
  };
  const attempts = [];
  const channel = new FakeChannel();
  channel.addHistory('m0', {
    bEnd: true,
    msgList: [raw('m2', { sendTime: 2_000 }), raw('m1', { sendTime: 1_500 })],
  });
  const provider = mount(t, channel, store, {
    onMessage: async message => { attempts.push(message.messageId); },
  });
  await provider.start();
  failNext = true;
  await channel.emit(raw('m1', { sendTime: 1_500 }));
  assert.deepEqual(attempts, ['m1']);
  assert.equal((await cursor(memory)).messageId, 'm0');
  assert.equal(provider.status().messagesReceived, 0);
  assert.equal(provider.status().lastOperation, 'message.sync');
  assert.match(provider.status().lastError, /cursor medium rejected/);

  await channel.emit(raw('m2', { sendTime: 2_000 }));
  assert.deepEqual(attempts, ['m1', 'm1', 'm2']);
  assert.deepEqual(channel.historyCalls.map(call => call.lastMsgId), ['m0', 'm0']);
  assert.equal((await cursor(memory)).messageId, 'm2');
  assert.equal(provider.status().messagesReceived, 2);

  await channel.emit(raw('m2', { sendTime: 2_000 }));
  assert.deepEqual(attempts, ['m1', 'm1', 'm2']);
  assert.equal(channel.historyCalls.length, 2);
});

test('latest initializes a newly discovered chat at its current tail without reading old history', async (t) => {
  const store = createMemoryCursorStore();
  const received = [];
  const channel = new FakeChannel();
  const provider = mount(t, channel, store, {
    onMessage: async message => { received.push(message.messageId); },
  });
  await provider.start();
  channel.sessions = [session('m0'), session('new-9', 'u-new-chat')];
  await provider.listConversations();
  assert.deepEqual(await cursor(store, 'u-new-chat'), {
    chatId: 'u-new-chat', messageId: 'new-9', sentAt: 0, baselineOnly: true,
  });
  assert.deepEqual(received, []);
  assert.equal(channel.historyCalls.some(call => call.chatId === 'u-new-chat'), false);
});

test('account mismatch is fail-closed before cursor load and blocks event progress until the original account returns', async (t) => {
  const memory = createMemoryCursorStore();
  let loads = 0;
  const store = {
    async load() { loads += 1; return memory.load(); },
    save: value => memory.save(value),
  };
  const wrongAtStart = new FakeChannel({ identity: { userId: 'other-account', userName: '其他账号' } });
  const rejected = mount(t, wrongAtStart, store);
  await assert.rejects(rejected.start(), { code: 'ecpan-identity-mismatch' });
  assert.equal(loads, 0, 'no cursor from the configured account may be read under another account');

  const received = [];
  const channel = new FakeChannel();
  const provider = mount(t, channel, store, {
    heartbeatIntervalMs: 10,
    onMessage: async message => { received.push(message.messageId); },
  });
  const generation = (await provider.start()).accountGeneration;
  channel.identity = { userId: 'other-account', userName: '其他账号' };
  await waitFor(() => provider.status().connectionState === 'failed');
  channel.sessions = [session('m1')];
  channel.addHistory('m0', { bEnd: true, msgList: [raw('m1', { sendTime: 1_500 })] });
  await channel.emit(raw('m1', { sendTime: 1_500 }));
  assert.deepEqual(received, []);
  assert.equal((await cursor(memory)).messageId, 'm0');
  assert.equal(channel.historyCalls.length, 0);

  channel.identity = { userId: BOT_ID, userName: '当前用户' };
  await waitFor(() => received.length === 1);
  assert.deepEqual(received, ['m1']);
  assert.equal(provider.status().accountGeneration, generation, 'heartbeat recovery keeps the same account generation');
  assert.equal((await cursor(memory)).messageId, 'm1');
});

test('close is idempotent and waits for an active cursor write before releasing the provider', async (t) => {
  const memory = createMemoryCursorStore();
  const entered = deferred();
  const release = deferred();
  const store = {
    load: () => memory.load(),
    async save(value) {
      if (value.messageId === 'm1') {
        entered.resolve();
        await release.promise;
      }
      return memory.save(value);
    },
  };
  const channel = new FakeChannel();
  channel.addHistory('m0', { bEnd: true, msgList: [raw('m1', { sendTime: 1_500 })] });
  const provider = mount(t, channel, store);
  await provider.start();
  const emitting = channel.emit(raw('m1', { sendTime: 1_500 }));
  await entered.promise;
  let closed = false;
  const closing = provider.close();
  void closing.then(() => { closed = true; });
  await delay(15);
  assert.equal(closed, false);
  assert.strictEqual(provider.close(), closing);
  release.resolve();
  try {
    await Promise.all([emitting, closing]);
  } finally {
    release.resolve();
  }
  assert.equal(closed, true);
  assert.equal((await cursor(memory)).messageId, 'm1');
  assert.equal(channel.unsubscribeCalls, 1);
  assert.equal(channel.closeCalls, 1);
});
