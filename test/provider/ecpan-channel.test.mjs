import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { EcpanChannel } from '../../src/provider/ecpan-channel.mjs';
import { searchEcpanContactsDetailed } from '../../src/provider/contacts.mjs';

const session = {
  chatId: 'u123',
  chatName: '数智01',
  chatWithId: '123',
  isGroupChat: false,
  disabled: false,
  hasGag: false,
  lastMsgId: 'previous',
};

class FakeConnection {
  constructor({ sendBehavior = 'success', sessions = [session], sessionError = null } = {}) {
    this.sendBehavior = sendBehavior;
    this.sessions = [...sessions];
    this.sessionError = sessionError;
    this.target = { title: 'pc-main' };
    this.dispatches = [];
    this.listeners = new Map();
    this.pageHandlers = new Map();
    this.closed = false;
    const custom = {
      __handlerMap: { GLOBAL_SEND_MSG: [() => {}] },
      dispatch: (event, payload) => {
        this.dispatches.push({ event, payload });
        const local = {
          chatId: payload.chatId,
          fromUserId: 'me',
          msgId: '-1',
          msgState: sendBehavior === 'failure' ? -1 : 1,
          message: { ...payload.message, seqId: 'native-seq' },
        };
        if (sendBehavior === 'success') {
          setImmediate(() => payload.sendSuccessCallback(local));
        } else if (sendBehavior === 'failure') {
          setImmediate(() => payload.sendFailCallback({ errMsg: '消息内有敏感词' }, null));
        }
      },
    };
    const sdk = {
      on: (event, handler) => this.pageHandlers.set(event, handler),
      off: (event, handler) => {
        if (this.pageHandlers.get(event) === handler) this.pageHandlers.delete(event);
      },
    };
    this.context = {
      window: {
        Cookies: { get: (name) => name === 'userId' ? 'me' : '当前用户' },
        G_STORE: { uid: 'me', name: '当前用户' },
        PCG: { common: { customEvent: custom, JSSDK: sdk } },
      },
      setTimeout,
      clearTimeout,
      setImmediate,
      console,
    };
  }

  async isSupported() { return true; }
  async evaluate(expression) {
    const result = await vm.runInNewContext(expression, this.context, { timeout: 2_000 });
    if (this.sendBehavior === 'cdp-error' && expression.includes('payload.sendSuccessCallback')) {
      const error = new Error('CDP closed after dispatch');
      error.code = 'ecpan-cdp-closed';
      throw error;
    }
    return result;
  }
  async getSessionList() {
    if (this.sessionError) throw this.sessionError;
    return [...this.sessions];
  }
  async getMessageList() {
    if (this.sendBehavior === 'history-cdp-error') {
      const error = new Error('history read failed after dispatch');
      error.code = 'ecpan-cdp-timeout';
      throw error;
    }
    const [sent] = this.dispatches;
    if (!sent || this.sendBehavior === 'timeout-empty') return { bEnd: true, msgList: [] };
    const failed = this.sendBehavior === 'failure';
    return {
      bEnd: true,
      msgList: [{
        chatId: sent.payload.chatId,
        fromUserId: 'me',
        fromUserName: '当前用户',
        msgId: failed ? '-1' : 'real-message-id',
        msgState: failed ? -1 : 1,
        sendTime: String(Date.now()),
        message: {
          ...sent.payload.message,
          seqId: 'native-seq',
        },
      }],
    };
  }
  on(method, listener) {
    const listeners = this.listeners.get(method) ?? new Set();
    listeners.add(listener);
    this.listeners.set(method, listeners);
    return () => listeners.delete(listener);
  }
  async request(method, params) {
    if (method === 'Runtime.addBinding') {
      this.bindingName = params.name;
      this.context.window[params.name] = (payload) => {
        for (const listener of this.listeners.get('Runtime.bindingCalled') ?? []) {
          listener({ name: params.name, payload });
        }
      };
    }
    if (method === 'Runtime.removeBinding') delete this.context.window[params.name];
    return {};
  }
  close() { this.closed = true; }
}

function searchChannel(response) {
  const connection = new FakeConnection();
  const calls = [];
  connection.context.window.PCG.common.JSSDK.call = async (module, action, payload) => {
    calls.push({ module, action, payload });
    return response;
  };
  const channel = new EcpanChannel({
    connection,
    identity: { userId: 'me', userName: '当前用户' },
    logger: { warn() {}, error() {} },
  });
  return { channel, connection, calls };
}

test('sendText uses full chatId, native seqId and history confirmation', async (t) => {
  const connection = new FakeConnection();
  const channel = await EcpanChannel.connect({ connection, logger: { warn() {}, error() {} } });
  t.after(() => channel.close());
  const result = await channel.sendText({ chatId: 'u123', text: 'P4-CDP-回显' });
  assert.equal(connection.dispatches.length, 1);
  const { payload } = connection.dispatches[0];
  assert.equal(payload.id, 'u123');
  assert.equal(payload.chatId, 'u123');
  assert.equal(payload.name, '数智01');
  assert.equal(payload.message.userName, '当前用户');
  assert.equal('seqId' in payload.message, false);
  assert.equal(result.messageId, 'real-message-id');
  assert.deepEqual(result.providerMessageIds, ['real-message-id']);
  assert.equal(result.verifiedInHistory, true);
  assert.equal(result.callback.type, 'success');
  assert.equal(result.callback.localMessage.message.seqId, 'native-seq');
});

test('sendText rejects sensitive-word failure without a second dispatch', async (t) => {
  const connection = new FakeConnection({ sendBehavior: 'failure' });
  const channel = await EcpanChannel.connect({ connection, logger: { warn() {}, error() {} } });
  t.after(() => channel.close());
  await assert.rejects(
    channel.sendText({ chatId: 'u123', text: 'blocked' }),
    (error) => error.code === 'ecpan-send-failed' && error.uncertain === false,
  );
  assert.equal(connection.dispatches.length, 1);
});

test('dispatch transport errors are uncertain and never trigger a second dispatch', async (t) => {
  const connection = new FakeConnection({ sendBehavior: 'cdp-error' });
  const channel = await EcpanChannel.connect({ connection, logger: { warn() {}, error() {} } });
  t.after(() => channel.close());
  await assert.rejects(channel.sendText({ chatId: 'u123', text: 'possibly sent', timeoutMs: 1_000 }), {
    code: 'ecpan-send-unconfirmed',
    uncertain: true,
  });
  assert.equal(connection.dispatches.length, 1);
});

test('history transport errors after dispatch are also uncertain', async (t) => {
  const connection = new FakeConnection({ sendBehavior: 'history-cdp-error' });
  const channel = await EcpanChannel.connect({ connection, logger: { warn() {}, error() {} } });
  t.after(() => channel.close());
  await assert.rejects(channel.sendText({ chatId: 'u123', text: 'possibly sent', timeoutMs: 1_000 }), {
    code: 'ecpan-send-unconfirmed',
    uncertain: true,
  });
  assert.equal(connection.dispatches.length, 1);
});

test('first-contact send uses GLOBAL_SEND_MSG only with explicit opt-in and a valid name', async (t) => {
  const connection = new FakeConnection({ sessions: [] });
  const channel = await EcpanChannel.connect({ connection, logger: { warn() {}, error() {} } });
  t.after(() => channel.close());
  const result = await channel.sendText({
    chatId: 'u123456789', text: '首次联系人消息', name: ' 邢爽 ', allowNewSession: true,
  });
  assert.equal(connection.dispatches.length, 1);
  const { event, payload } = connection.dispatches[0];
  assert.equal(event, 'GLOBAL_SEND_MSG');
  assert.equal(payload.id, 'u123456789');
  assert.equal(payload.chatId, 'u123456789');
  assert.equal(payload.name, '邢爽');
  assert.equal(payload.isGroup, false);
  assert.equal(result.messageId, 'real-message-id');
  assert.equal(result.verifiedInHistory, true);
});

test('missing chat without opt-in or a valid contact name never dispatches', async (t) => {
  const connection = new FakeConnection({ sessions: [] });
  const channel = await EcpanChannel.connect({ connection, logger: { warn() {}, error() {} } });
  t.after(() => channel.close());
  const attempts = [
    { text: 'plain' },
    { text: 'name only', name: '邢爽' },
    { text: 'missing name', allowNewSession: true },
    { text: 'blank name', name: '   ', allowNewSession: true },
    { text: 'long name', name: 'x'.repeat(81), allowNewSession: true },
  ];
  for (const attempt of attempts) {
    await assert.rejects(channel.sendText({ chatId: 'u999', ...attempt }), {
      code: 'ecpan-session-not-found',
    });
  }
  assert.deepEqual(connection.dispatches, []);
});

test('non-not-found session failures keep their original error and never dispatch', async (t) => {
  const failure = Object.assign(new Error('client structure changed'), { code: 'ecpan-sessions-invalid' });
  const connection = new FakeConnection({ sessionError: failure });
  const channel = await EcpanChannel.connect({ connection, logger: { warn() {}, error() {} } });
  t.after(() => channel.close());
  await assert.rejects(channel.sendText({
    chatId: 'u999', text: 'must not send', name: '邢爽', allowNewSession: true,
  }), (error) => error === failure);
  assert.deepEqual(connection.dispatches, []);
});

test('first-contact fallback is restricted to direct user chats', async (t) => {
  const connection = new FakeConnection({ sessions: [] });
  const channel = await EcpanChannel.connect({ connection, logger: { warn() {}, error() {} } });
  t.after(() => channel.close());
  await assert.rejects(channel.sendText({
    chatId: 'g123', text: 'must not send', name: '群聊', allowNewSession: true,
  }), { code: 'ecpan-session-not-found' });
  assert.deepEqual(connection.dispatches, []);
});

test('first-contact history failure stays uncertain and never retries dispatch', async (t) => {
  const connection = new FakeConnection({ sessions: [], sendBehavior: 'history-cdp-error' });
  const channel = await EcpanChannel.connect({ connection, logger: { warn() {}, error() {} } });
  t.after(() => channel.close());
  await assert.rejects(channel.sendText({
    chatId: 'u999', text: 'possibly sent', name: '邢爽', allowNewSession: true, timeoutMs: 1_000,
  }), { code: 'ecpan-send-unconfirmed', uncertain: true });
  assert.equal(connection.dispatches.length, 1);
  assert.equal(connection.dispatches[0].event, 'GLOBAL_SEND_MSG');
});

test('searchUsers preserves valid JSSDK paging and rejects malformed raw responses', async () => {
  for (const hasMore of [false, true]) {
    const { channel, calls } = searchChannel({
      data: {
        users: {
          data: [{ uid: 'person-1', name: '张三', mobile: '13812340000' }],
          hasMore,
        },
      },
    });
    const result = await channel.searchUsers('张三');
    assert.equal(result.hasMore, hasMore);
    assert.equal(result.users.length, 1);
    assert.equal(result.users[0].uid, 'person-1');
    assert.deepEqual(calls.map(({ module, action }) => ({ module, action })), [
      { module: 'search', action: 'searchContent' },
    ]);
    await channel.close();
  }

  const malformed = [
    { data: { users: { data: [{ uid: 'person-1', name: '张三' }] } } },
    { data: { users: { data: [{ uid: 'person-1', name: '张三' }], hasMore: 'true' } } },
    { data: { users: { data: {}, hasMore: false } } },
    { data: { users: { hasMore: false } } },
    { data: {} },
  ];
  for (const response of malformed) {
    const { channel, connection } = searchChannel(response);
    await assert.rejects(channel.searchUsers('张三'), { code: 'ecpan-search-failed' });
    await channel.close();
    assert.equal(connection.closed, true);
  }
});

test('real channel contact search rejects a duplicate name with a missing uid', async () => {
  const { channel, connection, calls } = searchChannel({
    data: {
      users: {
        data: [
          { uid: 'person-1', name: '同名', mobile: '13812340000' },
          { uid: null, name: '同名', mobile: '13812340001' },
        ],
        hasMore: false,
      },
    },
  });
  await assert.rejects(
    searchEcpanContactsDetailed({
      connect: async () => channel,
      keyword: '同名',
      logger: { warn() {} },
    }),
    { name: 'TypeError', message: 'Contact search response contains an invalid user id' },
  );
  assert.equal(calls.length, 1);
  assert.equal(connection.closed, true);
});

test('onMessage unwraps event.detail and removes the page subscription on close', async () => {
  const connection = new FakeConnection();
  const channel = await EcpanChannel.connect({ connection, logger: { warn() {}, error() {} } });
  const received = [];
  await channel.onMessage((message) => { received.push(message); });
  const raw = { chatId: 'u123', msgId: 'incoming', fromUserId: 'other', message: { type: 1, message: '触发' } };
  connection.pageHandlers.get('chat.message.receivenewmsg')({ detail: raw });
  assert.deepEqual(received, [raw]);
  await channel.close();
  assert.equal(connection.closed, true);
  assert.equal(connection.pageHandlers.size, 0);
  assert.equal(connection.bindingName.startsWith('__dshEcpanConnectorMessage'), true);
});

test('page globals are namespaced away from a co-installed legacy dsh-im channel', async () => {
  const connection = new FakeConnection();
  // The legacy @xmanrui/dsh-im bundle installs the same shape under
  // `__dshEcpanSubscription<n>`; a first-contact channel there would be `1`.
  const legacyHandler = () => {};
  connection.context.window.__dshEcpanSubscription1 = {
    bus: { off() { throw new Error('legacy subscription must not be touched'); } },
    event: 'chat.message.receivenewmsg',
    handler: legacyHandler,
  };

  const channel = await EcpanChannel.connect({ connection, logger: { warn() {}, error() {} } });
  await channel.onMessage(() => {});
  assert.match(connection.bindingName, /^__dshEcpanConnectorMessage\d+[0-9a-f]{8}$/);
  assert.equal(connection.context.window.__dshEcpanSubscription1.handler, legacyHandler);
  const ours = Object.keys(connection.context.window)
    .filter(key => key.startsWith('__dshEcpanConnectorSubscription'));
  assert.equal(ours.length, 1);

  await channel.close();
  // Closing this channel must leave the other package's slot alone.
  assert.equal(connection.context.window.__dshEcpanSubscription1.handler, legacyHandler);
  assert.equal(Object.keys(connection.context.window)
    .filter(key => key.startsWith('__dshEcpanConnectorSubscription')).length, 0);
});

test('a superseded instance never deletes the live page slot of its successor', async () => {
  const connection = new FakeConnection();
  const channel = await EcpanChannel.connect({ connection, logger: { warn() {}, error() {} } });
  await channel.onMessage(() => {});
  const key = Object.keys(connection.context.window)
    .find(candidate => candidate.startsWith('__dshEcpanConnectorSubscription'));
  const slot = connection.context.window[key];
  assert.equal(typeof slot.owner, 'string');
  assert.equal(slot.owner.length, 8);
  const originalOff = slot.bus.off;
  let offs = 0;
  slot.bus.off = (...args) => { offs += 1; return originalOff.apply(slot.bus, args); };
  // Simulate a newer instance having taken the slot over before this close.
  slot.owner = 'successor';

  await channel.close();
  assert.equal(offs, 0, 'the superseded close must not off the successor handler');
  assert.equal(connection.context.window[key].owner, 'successor');
});

test('a stale instance never steals a page slot owned by a newer instance', async () => {
  const connection = new FakeConnection();
  // Plant a newer slot under every plausible key: whichever key this channel
  // computes, a newer owner already sits there.
  const planted = [];
  for (let index = 1; index <= 40; index += 1) {
    const handler = () => {};
    const slot = {
      bus: { off() { throw new Error('a stale instance must not off a newer handler'); } },
      event: 'chat.message.receivenewmsg',
      handler,
      owner: 'newer-instance',
      startedAt: Date.now() + 60_000,
    };
    connection.context.window[`__dshEcpanConnectorSubscription${index}`] = slot;
    planted.push(slot);
  }

  const channel = await EcpanChannel.connect({ connection, logger: { warn() {}, error() {} } });
  await channel.onMessage(() => {});
  const keys = Object.keys(connection.context.window)
    .filter(key => key.startsWith('__dshEcpanConnectorSubscription'));
  assert.equal(keys.length, 40, 'the stale channel must add no slot of its own');
  for (const slot of planted) assert.equal(slot.owner, 'newer-instance');
});

test('the page handler never throws after its CDP binding is gone', async () => {
  const connection = new FakeConnection();
  const channel = await EcpanChannel.connect({ connection, logger: { warn() {}, error() {} } });
  const received = [];
  await channel.onMessage((message) => { received.push(message); });
  // Simulate a close whose evaluate failed but whose removeBinding succeeded.
  await connection.request('Runtime.removeBinding', { name: connection.bindingName });
  const handler = connection.pageHandlers.get('chat.message.receivenewmsg');
  assert.doesNotThrow(() => handler({ detail: { chatId: 'u123', msgId: 'late' } }));
  assert.equal(received.length, 0);
  await channel.close();
});
