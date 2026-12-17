import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createEcpanProvider,
  ECPAN_NATIVE_CREDENTIAL,
  EcpanProvider,
  inspectEcpanLocalAccount,
} from '../../src/provider/index.mjs';
import { BOT_ID, CHAT_ID, FakeChannel, deferred, raw, session } from './fake-channel.mjs';

const logger = { warn() {}, error() {} };

async function waitFor(predicate, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for fake provider condition');
    await delay(2);
  }
}

function setup(t, {
  channel = new FakeChannel(),
  onMessage = async () => {},
  statuses = null,
  ...options
} = {}) {
  const factoryCalls = [];
  const provider = createEcpanProvider({
    expectedAccountId: BOT_ID,
    heartbeatIntervalMs: 60_000,
    logger,
    onMessage,
    ...(statuses ? { onStatus: (status) => statuses.push(status) } : {}),
    ...options,
    channelFactory: async (connectOptions) => {
      factoryCalls.push(connectOptions);
      return channel;
    },
  });
  t.after(() => provider.close());
  return { provider, channel, factoryCalls };
}

test('public entry point and read-only account inspection preserve identity and close the channel', async () => {
  assert.equal(ECPAN_NATIVE_CREDENTIAL, 'ecpan-cdp-local');
  const channel = new FakeChannel();
  const provider = createEcpanProvider({ expectedAccountId: BOT_ID, channelFactory: async () => channel });
  assert.ok(provider instanceof EcpanProvider);
  assert.equal(provider.identity, null);
  await provider.close();

  const inspectedChannel = new FakeChannel();
  let connectOptions;
  const identity = await inspectEcpanLocalAccount({
    expectedAccountId: BOT_ID,
    channelFactory: async (options) => {
      connectOptions = options;
      return inspectedChannel;
    },
  });
  assert.deepEqual(identity, { accountId: BOT_ID, displayName: '当前用户' });
  assert.equal(Object.isFrozen(identity), true);
  assert.equal(connectOptions.origin, 'http://127.0.0.1:9222');
  assert.equal(inspectedChannel.closeCalls, 1);
  assert.equal(inspectedChannel.subscribeCalls, 0);
  assert.equal(inspectedChannel.sessionCalls, 0);
});

test('inspection rejects an unexpected account and still closes the read-only channel', async () => {
  const channel = new FakeChannel();
  await assert.rejects(inspectEcpanLocalAccount({
    expectedAccountId: 'another-account',
    channelFactory: async () => channel,
  }), { code: 'ecpan-identity-mismatch' });
  assert.equal(channel.closeCalls, 1);
  assert.equal(channel.subscribeCalls, 0);
});

test('latest start is single-flight, baselines existing history and emits serializable status', async (t) => {
  const statuses = [];
  const { provider, channel, factoryCalls } = setup(t, { statuses });
  channel.addHistory('m0', { bEnd: true, msgList: [raw('old')] });

  const first = provider.start();
  const second = provider.start();
  assert.strictEqual(first, second);
  const status = await first;
  assert.strictEqual(provider.start(), first);
  assert.equal(factoryCalls.length, 1);
  assert.equal(channel.historyCalls.length, 0);
  assert.equal(channel.subscribeCalls, 1);
  assert.equal(status.ready, true);
  assert.equal(status.connectionState, 'connected');
  assert.equal(status.lastError, null);
  assert.ok(status.accountGeneration > 0);
  assert.deepEqual(provider.identity, { accountId: BOT_ID, displayName: '当前用户' });
  assert.equal(Object.isFrozen(provider.identity), true);
  assert.ok(statuses.length >= 2);
  assert.doesNotThrow(() => JSON.stringify(provider.status()));

  await channel.emit(raw('m0'));
  assert.equal(channel.historyCalls.length, 0);
  assert.equal(provider.status().messagesReceived, 0);
});

test('startup baseline backfills only fresh messages in chronological order', async (t) => {
  const received = [];
  const channel = new FakeChannel({ sessions: [session('fresh-2')] });
  channel.addHistory(0, {
    bEnd: true,
    msgList: [raw('fresh-2', { sendTime: 10_200 }), raw('fresh-1', { sendTime: 10_100 }), raw('old', { sendTime: 8_000 })],
  }, { forward: false });
  const { provider } = setup(t, {
    channel,
    baseline: 'startup',
    clock: { now: () => 10_000 },
    onMessage: async (message) => { received.push(message.messageId); },
  });

  await provider.start();
  assert.deepEqual(received, ['fresh-1', 'fresh-2']);
  assert.equal(channel.historyCalls.length, 1);
  assert.equal(channel.historyCalls[0].lastMsgId, 0);
  assert.equal(channel.historyCalls[0].forward, false);
  assert.equal(provider.status().messagesReceived, 2);

  await channel.emit(raw('fresh-2', { sendTime: 10_200 }));
  assert.deepEqual(received, ['fresh-1', 'fresh-2']);
});

test('startup backward pagination stops at the startup baseline without dropping fresh pages', async (t) => {
  const received = [];
  const channel = new FakeChannel({ sessions: [session('n2')] });
  channel.addHistory(0, {
    bEnd: false,
    msgList: [raw('n2', { sendTime: 20_200 }), raw('n1', { sendTime: 20_100 })],
  }, { forward: false });
  channel.addHistory('n1', {
    bEnd: true,
    msgList: [raw('old', { sendTime: 18_000 })],
  }, { forward: false });
  const { provider } = setup(t, {
    channel,
    baseline: 'startup',
    historyPageSize: 2,
    clock: { now: () => 20_000 },
    onMessage: async (message) => { received.push(message.messageId); },
  });

  await provider.start();
  assert.deepEqual(received, ['n1', 'n2']);
  assert.deepEqual(channel.historyCalls.map((call) => call.lastMsgId), [0, 'n1']);
  assert.ok(channel.historyCalls.every((call) => call.forward === false));
});

test('realtime events pull forward, sort, deduplicate and preserve normalized fields', async (t) => {
  const received = [];
  const { provider, channel } = setup(t, {
    onMessage: async (message) => { received.push(message); },
  });
  channel.addHistory('m0', {
    bEnd: true,
    msgList: [raw('m2', { sendTime: 2_000 }), raw('m1', { sendTime: 1_000 }), raw('m0', { sendTime: 500 })],
  });
  await provider.start();

  await channel.emit(raw('m2', { sendTime: 2_000 }));
  assert.deepEqual(received.map((message) => message.messageId), ['m1', 'm2']);
  assert.equal(received[0].providerMessageId, 'm1');
  assert.equal(received[0].providerSeqId, 'seq-m1');
  assert.equal(received[0].conversationId, CHAT_ID);
  assert.equal(received[0].plainText, true);
  assert.equal(channel.historyCalls[0].lastMsgId, 'm0');
  assert.equal(channel.historyCalls[0].forward, true);

  await channel.emit(raw('m2', { sendTime: 2_000 }));
  assert.equal(channel.historyCalls.length, 1);
  assert.equal(received.length, 2);
});

test('same-chat realtime sync is serial and resumes from the last successful anchor', async (t) => {
  const firstCallback = deferred();
  const calls = [];
  let active = 0;
  let maximumActive = 0;
  const { provider, channel } = setup(t, {
    onMessage: async (message) => {
      calls.push(message.messageId);
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      try {
        if (message.messageId === 'm1') await firstCallback.promise;
      } finally {
        active -= 1;
      }
    },
  });
  channel.addHistory('m0', { bEnd: true, msgList: [raw('m1', { sendTime: 1_000 })] });
  channel.addHistory('m1', { bEnd: true, msgList: [raw('m2', { sendTime: 2_000 })] });
  await provider.start();

  const first = channel.emit(raw('m1', { sendTime: 1_000 }));
  await waitFor(() => calls.length === 1);
  const second = channel.emit(raw('m2', { sendTime: 2_000 }));
  await delay(10);
  assert.deepEqual(calls, ['m1']);
  assert.equal(channel.historyCalls.length, 1);
  firstCallback.resolve();
  try {
    await Promise.all([first, second]);
    await waitFor(() => calls.length === 2 && channel.historyCalls.length === 2);
  } finally {
    firstCallback.resolve();
  }
  assert.deepEqual(calls, ['m1', 'm2']);
  assert.deepEqual(channel.historyCalls.map((call) => call.lastMsgId), ['m0', 'm1']);
  assert.equal(maximumActive, 1);
});

test('onMessage failure does not advance the anchor or deliver later messages', async (t) => {
  const calls = [];
  let failFirst = true;
  const { provider, channel } = setup(t, {
    onMessage: async (message) => {
      calls.push(message.messageId);
      if (message.messageId === 'm1' && failFirst) {
        failFirst = false;
        throw new Error('official intake rejected the message');
      }
    },
  });
  channel.addHistory('m0', {
    bEnd: true,
    msgList: [raw('m2', { sendTime: 2_000 }), raw('m1', { sendTime: 1_000 })],
  });
  await provider.start();

  await channel.emit(raw('m1', { sendTime: 1_000 }));
  assert.deepEqual(calls, ['m1']);
  assert.equal(provider.status().lastOperation, 'message.sync');
  assert.match(provider.status().lastError, /official intake rejected/);

  await channel.emit(raw('m2', { sendTime: 2_000 }));
  assert.deepEqual(calls, ['m1', 'm1', 'm2']);
  assert.deepEqual(channel.historyCalls.map((call) => call.lastMsgId), ['m0', 'm0']);
  assert.equal(provider.status().messagesReceived, 2);
});

test('heartbeat discovers increments without a realtime event and close stops future polls', async (t) => {
  const received = [];
  const { provider, channel } = setup(t, {
    heartbeatIntervalMs: 15,
    onMessage: async (message) => { received.push(message.messageId); },
  });
  await provider.start();
  channel.sessions = [session('m1')];
  channel.addHistory('m0', { bEnd: true, msgList: [raw('m1')] });

  await waitFor(() => received.length === 1);
  assert.deepEqual(received, ['m1']);
  assert.ok(channel.supportCalls >= 1);
  assert.ok(channel.sessionCalls >= 3);
  const closing = provider.close();
  assert.strictEqual(provider.close(), closing);
  await closing;
  const pollsAtClose = channel.sessionCalls;
  await delay(40);
  assert.equal(channel.sessionCalls, pollsAtClose);
  assert.equal(channel.unsubscribeCalls, 1);
  assert.equal(channel.closeCalls, 1);
  assert.equal(channel.listener, null);
  assert.equal(provider.status().ready, false);
  assert.equal(provider.status().connectionState, 'idle');
});

test('start rejects identity mismatch before subscribing and cleans the channel', async (t) => {
  const channel = new FakeChannel({ identity: { userId: 'wrong-account', userName: '其他账号' } });
  const { provider } = setup(t, { channel });
  await assert.rejects(provider.start(), { code: 'ecpan-identity-mismatch' });
  assert.equal(channel.subscribeCalls, 0);
  assert.equal(channel.closeCalls, 1);
  assert.equal(provider.identity, null);
  assert.equal(provider.status().ready, false);
  assert.equal(provider.status().connectionState, 'failed');
});

test('heartbeat rejects an account switch, gates sends and recovers on the original account', async (t) => {
  const { provider, channel } = setup(t, { heartbeatIntervalMs: 15 });
  await provider.start();
  channel.identity = { userId: 'wrong-account', userName: '其他账号' };
  await waitFor(() => provider.status().connectionState === 'failed');
  assert.equal(provider.status().ready, false);
  assert.throws(() => provider.sendMessage({ target: { chatId: CHAT_ID }, text: 'blocked' }), {
    code: 'bot-not-connected',
  });
  assert.equal(channel.sendCalls.length, 0);

  channel.identity = { userId: BOT_ID, userName: '当前用户' };
  await waitFor(() => provider.status().ready === true);
  assert.equal(provider.status().lastError, null);
});

test('text send returns a verified sent receipt and preserves request metadata', async (t) => {
  const { provider, channel } = setup(t);
  await provider.start();
  const receipt = await provider.sendMessage({
    target: { chatId: CHAT_ID, name: '联系人' },
    text: 'hello',
    requestId: 'request-1',
  });
  assert.equal(receipt.outcome, 'sent');
  assert.equal(receipt.messageId, 'sent-1');
  assert.deepEqual(receipt.providerMessageIds, ['sent-1']);
  assert.equal(receipt.verifiedInHistory, true);
  assert.equal(receipt.requestId, 'request-1');
  assert.equal(receipt.conversationId, CHAT_ID);
  assert.equal(channel.sendCalls.length, 1);
  assert.equal(channel.sendCalls[0].chatId, CHAT_ID);
  assert.equal(channel.sendCalls[0].text, 'hello');
  assert.equal(channel.sendCalls[0].name, '联系人');
  assert.equal('allowNewSession' in channel.sendCalls[0], false);
});

test('long text is split without breaking surrogate pairs and sent sequentially', async (t) => {
  const { provider, channel } = setup(t);
  await provider.start();
  const text = `${'x'.repeat(3_999)}😀tail`;
  const receipt = await provider.sendMessage({ target: { chatId: CHAT_ID }, text });
  assert.equal(channel.sendCalls.length, 2);
  assert.equal(channel.sendCalls[0].text.length, 3_999);
  assert.equal(channel.sendCalls[1].text, '😀tail');
  assert.equal(channel.sendCalls.map((call) => call.text).join(''), text);
  assert.equal(receipt.outcome, 'sent');
  assert.deepEqual(receipt.providerMessageIds, ['sent-1', 'sent-2']);
  assert.equal(receipt.messageId, 'sent-2');
});

test('definite provider rejection produces a failed receipt and never retries', async (t) => {
  const { provider, channel } = setup(t);
  channel.sendPlan = [Object.assign(new Error('sensitive content'), {
    code: 'ecpan-send-failed', uncertain: false,
  })];
  await provider.start();
  await assert.rejects(provider.sendMessage({ target: { chatId: CHAT_ID }, text: 'blocked' }), (error) => {
    assert.equal(error.code, 'ecpan-send-failed');
    assert.equal(error.published, 'no');
    assert.equal(error.uncertain, false);
    assert.equal(error.receipt.outcome, 'failed');
    assert.deepEqual(error.receipt.providerMessageIds, []);
    return true;
  });
  assert.equal(channel.sendCalls.length, 1);
});

test('unconfirmed dispatch produces an unknown receipt and never retries', async (t) => {
  const { provider, channel } = setup(t);
  channel.sendPlan = [Object.assign(new Error('CDP closed after dispatch'), {
    code: 'ecpan-send-unconfirmed', uncertain: true,
  })];
  await provider.start();
  await assert.rejects(provider.sendMessage({ target: { chatId: CHAT_ID }, text: 'possibly sent' }), (error) => {
    assert.equal(error.code, 'ecpan-send-unconfirmed');
    assert.equal(error.published, 'unknown');
    assert.equal(error.uncertain, true);
    assert.equal(error.receipt.outcome, 'unknown');
    return true;
  });
  assert.equal(channel.sendCalls.length, 1);
});

test('a later definite chunk failure returns partial with only confirmed provider ids', async (t) => {
  const { provider, channel } = setup(t);
  channel.sendPlan = [
    { messageId: 'part-1', providerMessageIds: ['part-1'], verifiedInHistory: true },
    Object.assign(new Error('second chunk rejected'), { code: 'ecpan-send-failed', uncertain: false }),
  ];
  await provider.start();
  await assert.rejects(provider.sendMessage({ target: { chatId: CHAT_ID }, text: 'x'.repeat(4_001) }), (error) => {
    assert.equal(error.partial, true);
    assert.equal(error.published, 'unknown');
    assert.equal(error.receipt.outcome, 'partial');
    assert.equal(error.receipt.messageId, 'part-1');
    assert.deepEqual(error.receipt.providerMessageIds, ['part-1']);
    return true;
  });
  assert.equal(channel.sendCalls.length, 2);
});

test('an uncertain later chunk returns partial with the confirmed prefix and never retries', async (t) => {
  const { provider, channel } = setup(t);
  channel.sendPlan = [
    { messageId: 'part-1', providerMessageIds: ['part-1'], verifiedInHistory: true },
    Object.assign(new Error('second chunk uncertain'), { code: 'ecpan-send-unconfirmed', uncertain: true }),
  ];
  await provider.start();
  await assert.rejects(provider.sendMessage({ target: { chatId: CHAT_ID }, text: 'x'.repeat(4_001) }), (error) => {
    assert.equal(error.partial, true);
    assert.equal(error.published, 'unknown');
    assert.equal(error.receipt.outcome, 'partial');
    assert.deepEqual(error.receipt.providerMessageIds, ['part-1']);
    assert.deepEqual(error.receipt.error, {
      code: 'ecpan-send-unconfirmed', message: 'second chunk uncertain',
    });
    return true;
  });
  assert.equal(channel.sendCalls.length, 2);
});

test('same-chat outbound sends are serialized', async (t) => {
  const firstSend = deferred();
  const { provider, channel } = setup(t);
  channel.sendPlan = [async () => {
    await firstSend.promise;
    return { messageId: 'first', providerMessageIds: ['first'], verifiedInHistory: true };
  }];
  await provider.start();
  const first = provider.sendMessage({ target: { chatId: CHAT_ID }, text: 'first' });
  await waitFor(() => channel.sendCalls.length === 1);
  const second = provider.sendMessage({ target: { chatId: CHAT_ID }, text: 'second' });
  await delay(10);
  assert.equal(channel.sendCalls.length, 1);
  firstSend.resolve();
  try {
    const receipts = await Promise.all([first, second]);
    assert.deepEqual(receipts.map((receipt) => receipt.outcome), ['sent', 'sent']);
  } finally {
    firstSend.resolve();
  }
  assert.equal(channel.sendCalls.length, 2);
  assert.deepEqual(channel.sendCalls.map((call) => call.text), ['first', 'second']);
});

test('invalid attachments fail explicitly before any provider send', async (t) => {
  const { provider, channel } = setup(t);
  await provider.start();
  await assert.rejects(provider.sendMessage({
    target: { chatId: CHAT_ID },
    text: 'with attachment',
    attachments: [{ kind: 'file', fileName: 'a.txt' }],
  }), { code: 'ecpan-attachment-content-invalid', published: 'no', uncertain: false });
  assert.equal(channel.sendCalls.length, 0);
});

test('conversation, history and contact reads use normalized read-only shapes', async (t) => {
  const { provider, channel } = setup(t);
  channel.addHistory(0, {
    bEnd: false,
    msgList: [raw('m2', { sendTime: 2_000 }), raw('m1', { sendTime: 1_000 })],
  }, { forward: false });
  channel.userSearch = {
    users: [{ uid: 'person-1', name: '张三', mobile: '13812340000', deptName: '研发部' }],
    hasMore: false,
  };
  channel.groupSearch = {
    groups: [{ groupId: 'group-1', name: '项目群', memberCount: 3 }],
    hasMore: true,
  };
  await provider.start();

  const conversations = await provider.listConversations();
  assert.deepEqual(conversations, [{ chatId: CHAT_ID, chatName: '联系人', isGroupChat: false, lastMsgId: 'm0' }]);
  const history = await provider.readHistory({ chatId: CHAT_ID, limit: 2 });
  assert.deepEqual(history.messages.map((message) => message.messageId), ['m1', 'm2']);
  assert.equal(history.next, 'm1');
  assert.equal(history.bEnd, false);
  const contacts = await provider.searchContacts({ query: '项目', scope: 'all' });
  assert.deepEqual(contacts.contacts.map((entry) => entry.kind), ['user', 'group']);
  assert.equal(contacts.complete, false);
  assert.equal(contacts.hasMore, true);
});

test('close waits for an active onMessage callback and is idempotent', async (t) => {
  const callback = deferred();
  const entered = deferred();
  const { provider, channel } = setup(t, {
    onMessage: async () => {
      entered.resolve();
      await callback.promise;
    },
  });
  channel.addHistory('m0', { bEnd: true, msgList: [raw('m1')] });
  await provider.start();
  const emitting = channel.emit(raw('m1'));
  await entered.promise;
  const closing = provider.close();
  let closed = false;
  void closing.then(() => { closed = true; });
  await delay(15);
  assert.equal(closed, false);
  assert.strictEqual(provider.close(), closing);
  callback.resolve();
  try {
    await Promise.all([emitting, closing]);
  } finally {
    callback.resolve();
  }
  assert.equal(closed, true);
  assert.equal(channel.unsubscribeCalls, 1);
  assert.equal(channel.closeCalls, 1);
  assert.equal(provider.status().connectionState, 'idle');
  assert.throws(() => provider.sendMessage({ target: { chatId: CHAT_ID }, text: 'closed' }), {
    code: 'bot-not-connected',
  });
});
