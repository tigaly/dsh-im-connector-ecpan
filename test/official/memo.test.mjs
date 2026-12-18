import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { apply as applyEcpanConnector } from '../../src/official/index.mjs';
import { createEcpanMessaging } from '../../src/official/messaging.mjs';
import { createEcpanMemoSidecar, publicMemoItem } from '../../src/official/memo.mjs';
import {
  ECPAN_MEMO_DOMAIN,
  ECPAN_MEMO_DOMAIN_NAME,
  ecpanMemoKey,
  openEcpanMemoStore,
} from '../../src/official/memo-store.mjs';
import { createEcpanProviderRegistry } from '../../src/official/provider-registry.mjs';

const BOT_ID = 'bot-08e196aa97c5';
const OTHER_BOT_ID = 'bot-08e196aa97c6';
const BOT_SATORI = 'ecpan:local-0123456789abcdef01234567';
const OTHER_SATORI = 'ecpan:local-fedcba9876543210fedcba98';
const SENT_AT = 1_700_000_000_000;
const CAPTURED_AT = '2026-01-02T03:04:05.000Z';

/**
 * The official storageDomain form, reduced to the surface this package uses.
 *
 * The medium outlives a close/reopen of the domain handle (records live in the
 * fake's own state, not in the domain object), so a test can prove persistence
 * rather than only an in-memory path.
 */
function createFakeStorageDomain() {
  const opens = [];
  const domains = new Map();
  const media = new Map();
  const fake = {
    opens,
    domains,
    media,
    /** Tests flip this to prove the `meta` counter fallback. */
    global: true,
    /** Domain names whose open must fail, for the plugin degrade path. */
    failOn: new Set(),
    async open(spec) {
      if (fake.failOn.has(spec.name)) throw new Error(`domain ${spec.name} is unavailable`);
      const existing = domains.get(spec.name);
      if (existing) {
        existing.closed = false;
        return existing;
      }
      if (!media.has(spec.name)) media.set(spec.name, { tables: new Map(), global: undefined });
      const state = media.get(spec.name);
      const tables = new Map();
      const domain = {
        spec,
        closed: false,
        table(name) {
          if (!spec.tables[name]) throw new Error(`unknown table ${name}`);
          if (!tables.has(name)) tables.set(name, createTable(name, spec.tables[name].valueSchema, state));
          return tables.get(name);
        },
        async close() { domain.closed = true; },
      };
      if (spec.global) {
        // The handle disappears when `fake.global` is false, which is how a
        // backend without `setGlobal` behaves for an already-open unit.
        Object.defineProperty(domain, 'global', {
          enumerable: true,
          configurable: true,
          get() {
            if (fake.global === false) return undefined;
            if (fake.global === 'throw') throw new Error('global exploded');
            return {
              get: () => structuredClone(state.global ?? spec.global.initial),
              async set(value) {
                state.global = structuredClone(spec.global.schema.parse(value));
              },
            };
          },
        });
      }
      opens.push(domain);
      domains.set(spec.name, domain);
      return domain;
    },
  };
  return fake;
}

function createTable(name, schema, state) {
  if (!state.tables.has(name)) state.tables.set(name, new Map());
  const records = state.tables.get(name);
  return {
    records,
    get: (key) => records.get(key),
    keys: () => records.keys(),
    entries: () => records.entries(),
    get size() { return records.size; },
    async put(key, value) {
      // Mirrors the per-record backend: every key becomes a path segment.
      if (!/^[a-zA-Z0-9_-]+$/u.test(key)) throw new Error(`invalid record key ${key}`);
      records.set(key, structuredClone(schema.parse(value)));
    },
    async delete(key) { return records.delete(key); },
    async deleteMany(keys) {
      let deleted = 0;
      for (const key of keys) if (records.delete(key)) deleted += 1;
      return deleted;
    },
    async update(key, fn) {
      const next = schema.parse(fn(structuredClone(records.get(key))));
      records.set(key, next);
      return next;
    },
  };
}

function resolveBotId(satoriId) {
  if (satoriId === BOT_SATORI) return BOT_ID;
  if (satoriId === OTHER_SATORI) return OTHER_BOT_ID;
  return null;
}

/** One normalized Ecpan provider message, as `adapter.mjs` puts it on `session.raw`. */
function normalized(overrides = {}) {
  return {
    messageId: 'm-1',
    providerMessageId: 'pm-1',
    providerSeqId: 'seq-1',
    providerMessageType: 1,
    senderId: 'u1001',
    senderName: '张三',
    senderIsBot: false,
    kind: 'direct',
    conversationId: 'u1001',
    groupId: null,
    groupName: null,
    content: '明天把周报发我',
    originalContent: '明天把周报发我',
    addressed: true,
    mentionKind: 'direct',
    todoCandidate: true,
    memoEligible: true,
    quoteStatus: 'none',
    quoteTargetId: null,
    quoteSenderUserId: null,
    progressNotice: false,
    images: [],
    files: [],
    sentAt: SENT_AT,
    ...overrides,
  };
}

/** A `satori/receive` frame: only the fields the official pipeline really sets. */
function frame(raw, { type = 'message', botId = BOT_SATORI, platform = 'ecpan', senderIsBot = false } = {}) {
  return {
    type,
    bot: { id: botId, platform },
    raw,
    message: { sender: { id: raw?.senderId ?? 'u1001', isBot: senderIsBot } },
  };
}

async function mount(t, {
  now = () => Date.parse(CAPTURED_AT), resolver = resolveBotId, store = null, failure = null,
} = {}) {
  const storageDomain = createFakeStorageDomain();
  // One clock for both halves: `createdAt` is the capture time the DTO reports.
  const clock = () => new Date(now()).toISOString();
  const memoStore = store ?? await openEcpanMemoStore(storageDomain, { now: clock });
  const warnings = [];
  const logger = { warn: (...args) => warnings.push(args) };
  const sidecar = createEcpanMemoSidecar({
    store: memoStore, logger, now, resolveBotId: resolver, failure,
  });
  t.after(async () => {
    await sidecar.close();
    if (!store) await memoStore.close();
  });
  return { storageDomain, memoStore, sidecar, warnings, logger };
}

test('the memo unit declares its tables and both cursor homes', async () => {
  assert.equal(ECPAN_MEMO_DOMAIN.name, ECPAN_MEMO_DOMAIN_NAME);
  assert.equal(ECPAN_MEMO_DOMAIN_NAME, 'ecpan_memo');
  assert.equal(ECPAN_MEMO_DOMAIN.version, 1);
  assert.equal(ECPAN_MEMO_DOMAIN.layout, 'per-record');
  assert.deepEqual(Object.keys(ECPAN_MEMO_DOMAIN.tables).sort(), ['ack', 'fence', 'memo', 'meta']);
  assert.deepEqual(ECPAN_MEMO_DOMAIN.global.initial, { version: 1, seq: 0 });
  assert.throws(() => ECPAN_MEMO_DOMAIN.tables.memo.valueSchema.parse({ version: 1, seq: 0 }));
  assert.throws(() => ECPAN_MEMO_DOMAIN.tables.meta.valueSchema.parse({ version: 1, seq: -1 }));
  assert.deepEqual(ECPAN_MEMO_DOMAIN.tables.meta.valueSchema.parse({ version: 1, seq: 4 }), { version: 1, seq: 4 });
});

test('capture does not depend on admission: an unlisted chat is still recorded', async (t) => {
  const { sidecar, memoStore } = await mount(t);
  // Nothing here knows any `access.chats`; the sidecar sees the frame and stores it.
  await sidecar.handle(frame(normalized({ conversationId: 'u9999', senderId: 'u9999' })));
  const page = await memoStore.readPage({ botId: BOT_ID, afterSeq: 0 });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].chatId, 'u9999');
});

test('capture reads the provider payload from a live Session envelope', async (t) => {
  const { sidecar, memoStore } = await mount(t);
  // A live Cordis `Session` keeps the provider event under `event` and exposes
  // `raw` nowhere: `session.raw` is undefined while `session.event.raw` is the
  // frame. Reading only `session.raw` dropped every real delivery silently.
  const plain = frame(normalized({ conversationId: 'u8888', senderId: 'u8888' }));
  const live = {
    type: plain.type,
    bot: plain.bot,
    message: plain.message,
    event: { type: plain.type, timestamp: Date.now(), raw: plain.raw },
  };
  assert.equal(live.raw, undefined);
  await sidecar.handle(live);
  const page = await memoStore.readPage({ botId: BOT_ID, afterSeq: 0 });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].chatId, 'u8888');
});

test('the receive listener resolves even when the store throws', async (t) => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const warnings = [];
  const sidecar = createEcpanMemoSidecar({
    store: { record() { throw new Error('disk on fire'); } },
    logger: { warn: (...args) => warnings.push(args) },
    now: () => Date.parse(CAPTURED_AT),
    resolveBotId,
  });
  sidecar.attach(ctx);
  // `bot.receive` awaits exactly this call; a rejection here would fail the ACK.
  await ctx.parallel('satori/receive', frame(normalized()));
  assert.equal(warnings.length, 1);
  assert.match(String(warnings[0][0]), /capture failed/u);
  await sidecar.close();
});

test('the receive listener resolves when the store rejects asynchronously', async (t) => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const sidecar = createEcpanMemoSidecar({
    store: { record: async () => { throw new Error('write refused'); } },
    logger: { warn() {} },
    now: () => Date.parse(CAPTURED_AT),
    resolveBotId,
  });
  sidecar.attach(ctx);
  await ctx.parallel('satori/receive', frame(normalized()));
  await sidecar.close();
});

test('a malformed frame is skipped without failing the receive', async (t) => {
  const { sidecar, memoStore, warnings } = await mount(t);
  await sidecar.handle(frame(normalized({ senderId: '' })));
  await sidecar.handle(frame(normalized({ messageId: '' })));
  assert.equal((await memoStore.readPage({ botId: BOT_ID, afterSeq: 0 })).items.length, 0);
  assert.equal(warnings.length, 2);
});

test('capture is idempotent per bot, chat and message id', async (t) => {
  const { sidecar, memoStore } = await mount(t);
  const inbound = frame(normalized());
  await sidecar.handle(inbound);
  await sidecar.handle(inbound);
  await sidecar.handle(frame(normalized({ content: '重投的相同消息' })));
  const page = await memoStore.readPage({ botId: BOT_ID, afterSeq: 0 });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].seq, 1, 'a redelivery must not move the cursor');
});

test('the bot never captures its own messages', async (t) => {
  const { sidecar, memoStore } = await mount(t);
  await sidecar.handle(frame(normalized({ senderIsBot: true })));
  assert.equal((await memoStore.readPage({ botId: BOT_ID, afterSeq: 0 })).items.length, 0);
});

test('progress notices are never captured', async (t) => {
  const { sidecar, memoStore } = await mount(t);
  await sidecar.handle(frame(normalized({ progressNotice: true })));
  assert.equal((await memoStore.readPage({ botId: BOT_ID, afterSeq: 0 })).items.length, 0);
});

test('an inbound frame whose sender is marked as a bot is skipped', async (t) => {
  const { sidecar, memoStore } = await mount(t);
  await sidecar.handle(frame(normalized(), { senderIsBot: true }));
  assert.equal((await memoStore.readPage({ botId: BOT_ID, afterSeq: 0 })).items.length, 0);
});

test('frames of another platform are ignored', async (t) => {
  const { sidecar, memoStore } = await mount(t);
  await sidecar.handle(frame(normalized(), { platform: 'lark', botId: 'lark:app' }));
  assert.equal((await memoStore.readPage({ botId: BOT_ID, afterSeq: 0 })).items.length, 0);
});

test('interaction frames are not memo material', async (t) => {
  const { sidecar, memoStore } = await mount(t);
  await sidecar.handle(frame(normalized(), { type: 'interaction/button' }));
  assert.equal((await memoStore.readPage({ botId: BOT_ID, afterSeq: 0 })).items.length, 0);
  await sidecar.handle({ type: 'message' });
  await sidecar.handle(null);
  assert.equal((await memoStore.readPage({ botId: BOT_ID, afterSeq: 0 })).items.length, 0);
});

test('an unmapped Satori bot is skipped loudly instead of mis-attributed', async (t) => {
  const { sidecar, memoStore, warnings } = await mount(t);
  await sidecar.handle(frame(normalized(), { botId: 'ecpan:local-ffffffffffffffffffffffff' }));
  assert.equal(warnings.length, 1);
  assert.match(String(warnings[0][0]), /no connector bot owns/u);
  assert.equal((await memoStore.readPage({ botId: BOT_ID, afterSeq: 0 })).items.length, 0);
});

test('captures are attributed to the connector bot id, not the Satori id', async (t) => {
  const { sidecar, memoStore } = await mount(t);
  await sidecar.handle(frame(normalized(), { botId: OTHER_SATORI }));
  const page = await memoStore.readPage({ botId: OTHER_BOT_ID, afterSeq: 0 });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].botId, OTHER_BOT_ID);
  assert.equal((await memoStore.readPage({ botId: BOT_ID, afterSeq: 0 })).items.length, 0);
});

test('one chat is written in arrival order even when writes overlap', async (t) => {
  const storageDomain = createFakeStorageDomain();
  const inner = await openEcpanMemoStore(storageDomain);
  t.after(() => inner.close());
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const order = [];
  const slow = {
    async record(message, options) {
      order.push(`start:${message.messageId}`);
      // The first capture of the chat is held open while the second arrives.
      if (message.messageId === 'm-1') await gate;
      return inner.record(message, options);
    },
    readPage: (input) => inner.readPage(input),
    ack: (input) => inner.ack(input),
  };
  const sidecar = createEcpanMemoSidecar({ store: slow, logger: { warn() {} }, now: () => Date.parse(CAPTURED_AT), resolveBotId });
  const first = sidecar.handle(frame(normalized({ messageId: 'm-1' })));
  const second = sidecar.handle(frame(normalized({ messageId: 'm-2', providerMessageId: 'pm-2' })));
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await Promise.all([first, second]);
  assert.deepEqual(order, ['start:m-1', 'start:m-2'], 'the second capture waited for the first');
  const page = await inner.readPage({ botId: BOT_ID, afterSeq: 0 });
  assert.deepEqual(page.items.map((item) => item.messageId), ['m-1', 'm-2']);
  await sidecar.close();
});

test('different chats are not serialized behind each other', async (t) => {
  const storageDomain = createFakeStorageDomain();
  const inner = await openEcpanMemoStore(storageDomain);
  t.after(() => inner.close());
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const slow = {
    async record(message, options) {
      if (message.conversationId === 'u1001') await gate;
      return inner.record(message, options);
    },
    readPage: (input) => inner.readPage(input),
    ack: (input) => inner.ack(input),
  };
  const sidecar = createEcpanMemoSidecar({ store: slow, logger: { warn() {} }, now: () => Date.parse(CAPTURED_AT), resolveBotId });
  const blocked = sidecar.handle(frame(normalized({ messageId: 'm-1' })));
  await sidecar.handle(frame(normalized({ messageId: 'm-2', conversationId: 'u2002', senderId: 'u2002' })));
  const page = await inner.readPage({ botId: BOT_ID, afterSeq: 0 });
  assert.deepEqual(page.items.map((item) => item.chatId), ['u2002'], 'the other chat already landed');
  release();
  await blocked;
  await sidecar.close();
});

test('a committed page advances the acknowledged cursor', async (t) => {
  const { sidecar, memoStore } = await mount(t);
  await sidecar.handle(frame(normalized({ messageId: 'm-1' })));
  await sidecar.handle(frame(normalized({ messageId: 'm-2', providerMessageId: 'pm-2' })));
  const first = await sidecar.list({ botId: BOT_ID, consumer: 'rdmgmt', afterSeq: 0 });
  assert.deepEqual(first.items.map((item) => item.seq), [1, 2]);
  const acked = await sidecar.ack({ botId: BOT_ID, consumer: 'rdmgmt', seq: first.nextSeq });
  assert.deepEqual(acked, { botId: BOT_ID, consumer: 'rdmgmt', seq: 2 });
  await sidecar.handle(frame(normalized({ messageId: 'm-3', providerMessageId: 'pm-3' })));
  const second = await sidecar.list({ botId: BOT_ID, consumer: 'rdmgmt' });
  assert.deepEqual(second.items.map((item) => item.messageId), ['m-3']);
  assert.equal(second.nextSeq, 3);
  assert.equal(second.hasMore, false);
  assert.equal((await memoStore.readPage({ botId: BOT_ID, consumer: 'rdmgmt' })).items.length, 1);
});

test('a page reports hasMore and the next page starts after nextSeq', async (t) => {
  const { sidecar } = await mount(t);
  for (const index of [1, 2, 3]) {
    await sidecar.handle(frame(normalized({ messageId: `m-${index}`, providerMessageId: `pm-${index}` })));
  }
  const first = await sidecar.list({ botId: BOT_ID, afterSeq: 0, limit: 2 });
  assert.deepEqual(first.items.map((item) => item.seq), [1, 2]);
  assert.equal(first.nextSeq, 2);
  assert.equal(first.hasMore, true);
  const second = await sidecar.list({ botId: BOT_ID, afterSeq: first.nextSeq, limit: 2 });
  assert.deepEqual(second.items.map((item) => item.seq), [3]);
  assert.equal(second.nextSeq, 3);
  assert.equal(second.hasMore, false);
  const empty = await sidecar.list({ botId: BOT_ID, afterSeq: second.nextSeq });
  assert.equal(empty.items.length, 0);
  assert.equal(empty.nextSeq, second.nextSeq);
});

test('the cursor never defaults to the newest seq without an acknowledgement', async (t) => {
  const { sidecar } = await mount(t);
  await sidecar.handle(frame(normalized()));
  await assert.rejects(
    sidecar.list({ botId: BOT_ID }),
    (error) => error.code === 'ecpan-memo-cursor-required',
  );
  assert.equal((await sidecar.list({ botId: BOT_ID, afterSeq: 0 })).items.length, 1);
});

test('an acknowledgement never moves backwards and never exceeds the assigned seq', async (t) => {
  const { sidecar } = await mount(t);
  for (const index of [1, 2]) {
    await sidecar.handle(frame(normalized({ messageId: `m-${index}`, providerMessageId: `pm-${index}` })));
  }
  assert.deepEqual(await sidecar.ack({ botId: BOT_ID, seq: 2 }), { botId: BOT_ID, consumer: 'rdmgmt', seq: 2 });
  assert.deepEqual(await sidecar.ack({ botId: BOT_ID, seq: 1 }), { botId: BOT_ID, consumer: 'rdmgmt', seq: 2 });
  await assert.rejects(
    sidecar.ack({ botId: BOT_ID, seq: 9 }),
    (error) => error.code === 'ecpan-memo-invalid',
  );
});

test('the outbox of one bot never leaks into another bot', async (t) => {
  const { sidecar } = await mount(t);
  await sidecar.handle(frame(normalized({ messageId: 'm-1' })));
  await sidecar.handle(frame(normalized({ messageId: 'm-2' }), { botId: OTHER_SATORI }));
  const mine = await sidecar.list({ botId: BOT_ID, afterSeq: 0 });
  const theirs = await sidecar.list({ botId: OTHER_BOT_ID, afterSeq: 0 });
  assert.deepEqual(mine.items.map((item) => item.botId), [BOT_ID]);
  assert.deepEqual(theirs.items.map((item) => item.botId), [OTHER_BOT_ID]);
  assert.deepEqual(mine.items.map((item) => item.seq), [1]);
  assert.deepEqual(theirs.items.map((item) => item.seq), [2]);
});

test('the DTO carries exactly the legacy public field set', async (t) => {
  const { sidecar } = await mount(t);
  await sidecar.handle(frame(normalized()));
  const { items } = await sidecar.list({ botId: BOT_ID, afterSeq: 0 });
  const expected = {
    seq: 1,
    sourceMessageKey: `${BOT_ID}:u1001:m-1`,
    botId: BOT_ID,
    channel: 'ecpan',
    messageId: 'm-1',
    providerSeqId: 'seq-1',
    providerMessageType: '1',
    chatId: 'u1001',
    chatType: 'direct',
    groupId: null,
    groupName: null,
    senderId: 'u1001',
    senderName: '张三',
    originalText: '明天把周报发我',
    sentAt: new Date(SENT_AT).toISOString(),
    capturedAt: CAPTURED_AT,
    addressed: true,
    mentionKind: 'direct',
    todoCandidate: true,
    memoVersion: 2,
    memoEligible: true,
    quoteStatus: 'none',
    quoteTargetId: null,
    quoteSenderUserId: null,
    attachments: [],
  };
  assert.deepEqual(items[0], expected);
  assert.deepEqual(Object.keys(items[0]), Object.keys(expected));
  assert.equal(Object.keys(items[0]).length, 25, 'the legacy projection has 25 public fields');
});

test('a group message projects its group identity and stays unaddressed', async (t) => {
  const { sidecar } = await mount(t);
  await sidecar.handle(frame(normalized({
    kind: 'group',
    conversationId: 'g-77',
    groupId: null,
    groupName: '研发日报群',
    mentionKind: 'none',
    addressed: false,
    todoCandidate: false,
    memoEligible: false,
    content: '今天下午开会',
    originalContent: '今天下午开会',
  })));
  const { items } = await sidecar.list({ botId: BOT_ID, afterSeq: 0 });
  assert.equal(items[0].chatType, 'group');
  assert.equal(items[0].groupId, 'g-77', 'a missing groupId falls back to the chatId');
  assert.equal(items[0].groupName, '研发日报群');
  assert.equal(items[0].addressed, false);
  assert.equal(items[0].todoCandidate, false);
  assert.equal(items[0].memoEligible, false);
  assert.equal(items[0].originalText, '今天下午开会');
});

test('quote evidence and @所有人 decide memoEligible and todoCandidate', async (t) => {
  const { sidecar } = await mount(t);
  // Self-quote without an explicit memoEligible: the v2 derivation must apply.
  const quoted = normalized({
    kind: 'group', conversationId: 'g-77', mentionKind: 'none', addressed: false,
    quoteStatus: 'self', quoteTargetId: 'pm-0', quoteSenderUserId: 'u-bot',
  });
  delete quoted.memoEligible;
  await sidecar.handle(frame(quoted));
  const atAll = normalized({
    kind: 'group', conversationId: 'g-77', messageId: 'm-2', providerMessageId: 'pm-2',
    mentionKind: 'all', addressed: true, memoEligible: true,
  });
  await sidecar.handle(frame(atAll));
  const { items } = await sidecar.list({ botId: BOT_ID, afterSeq: 0 });
  assert.equal(items[0].memoEligible, true);
  assert.equal(items[0].quoteStatus, 'self');
  assert.equal(items[0].quoteTargetId, 'pm-0');
  assert.equal(items[0].quoteSenderUserId, 'u-bot');
  assert.equal(items[0].addressed, false);
  assert.equal(items[1].mentionKind, 'all');
  // Legacy rule: `addressed` is "direct or @me", so @所有人 stays unaddressed even
  // though the platform reported the message as addressed to the bot.
  assert.equal(items[1].addressed, false);
  assert.equal(items[1].memoEligible, true);
  assert.equal(items[1].todoCandidate, false, '@所有人 is never a todo candidate');
});

test('attachments degrade the original text but never carry bytes', async (t) => {
  const { sidecar } = await mount(t);
  await sidecar.handle(frame(normalized({
    messageId: 'm-1', content: '', originalContent: '',
    images: [{ name: 'a.png', mediaType: 'image/png', size: 12, width: 3, height: 4 }],
  })));
  await sidecar.handle(frame(normalized({
    messageId: 'm-2', providerMessageId: 'pm-2', content: '', originalContent: '',
    files: [{ fileName: '报表.xlsx', size: 2048 }],
  })));
  await sidecar.handle(frame(normalized({
    messageId: 'm-3', providerMessageId: 'pm-3', content: '', originalContent: '',
    images: [{ unavailableReason: 'expired' }], files: [{ name: 'b.pdf' }],
  })));
  const { items } = await sidecar.list({ botId: BOT_ID, afterSeq: 0 });
  assert.equal(items[0].originalText, '[图片]');
  assert.deepEqual(items[0].attachments, [{
    kind: 'image', name: 'a.png', mediaType: 'image/png', size: 12, width: 3, height: 4, unavailableReason: null,
  }]);
  assert.equal(items[1].originalText, '[文件]');
  assert.deepEqual(items[1].attachments, [{
    kind: 'file', name: '报表.xlsx', mediaType: null, size: 2048, width: null, height: null, unavailableReason: null,
  }]);
  assert.equal(items[2].originalText, '[附件]');
  assert.equal(items[2].attachments[0].name, '未命名图片');
  assert.equal(items[2].attachments[0].unavailableReason, 'expired');
  assert.equal(items[2].attachments[1].name, 'b.pdf');
});

test('a fenced source message can never be captured again', async (t) => {
  const { sidecar, memoStore } = await mount(t);
  await sidecar.handle(frame(normalized()));
  const key = `${BOT_ID}:u1001:m-1`;
  assert.deepEqual(await memoStore.fence({ botId: BOT_ID, sourceMessageKeys: [key] }), {
    botId: BOT_ID, fenced: 1, deleted: 1,
  });
  assert.equal((await sidecar.list({ botId: BOT_ID, afterSeq: 0 })).items.length, 0);
  const replayed = await memoStore.record(normalized(), { botId: BOT_ID });
  assert.equal(replayed, null, 'the fence wins over a historical replay');
  assert.equal((await sidecar.list({ botId: BOT_ID, afterSeq: 0 })).items.length, 0);
});

test('a fenced row disappears from a page even before it is deleted', async (t) => {
  const { sidecar, memoStore, storageDomain } = await mount(t);
  await sidecar.handle(frame(normalized()));
  // Write the fence alone, then read: a crash between the two writes must not
  // resurrect the identity through a page.
  const fence = storageDomain.domains.get(ECPAN_MEMO_DOMAIN_NAME).table('fence');
  await fence.put('boom', { version: 1, botId: BOT_ID, sourceMessageKey: `${BOT_ID}:u1001:m-1`, createdAt: CAPTURED_AT });
  assert.equal((await sidecar.list({ botId: BOT_ID, afterSeq: 0 })).items.length, 0);
  assert.equal((await memoStore.readPage({ botId: BOT_ID, afterSeq: 0 })).items.length, 0);
});

test('purging the newest row never lets a seq be reused', async (t) => {
  const { sidecar, memoStore } = await mount(t);
  await sidecar.handle(frame(normalized({ messageId: 'm-1' })));
  await sidecar.handle(frame(normalized({ messageId: 'm-2', providerMessageId: 'pm-2' })));
  await memoStore.fence({ botId: BOT_ID, sourceMessageKeys: [`${BOT_ID}:u1001:m-2`] });
  await sidecar.handle(frame(normalized({ messageId: 'm-3', providerMessageId: 'pm-3' })));
  const page = await sidecar.list({ botId: BOT_ID, afterSeq: 0 });
  assert.deepEqual(page.items.map((item) => item.seq), [1, 3], 'seq 2 stays burned');
  // A consumer that acknowledged 2 before the purge can still re-ack it.
  assert.deepEqual(await memoStore.ack({ botId: BOT_ID, seq: 2 }), { botId: BOT_ID, consumer: 'rdmgmt', seq: 2 });
});

test('the fence refuses a key of a different bot', async (t) => {
  const { memoStore } = await mount(t);
  await assert.rejects(
    memoStore.fence({ botId: BOT_ID, sourceMessageKeys: [`${OTHER_BOT_ID}:u1:m-1`] }),
    (error) => error.code === 'ecpan-memo-invalid',
  );
  await assert.rejects(
    memoStore.fence({ botId: BOT_ID, sourceMessageKeys: [] }),
    (error) => error.code === 'ecpan-memo-invalid',
  );
});

test('the unit survives a store restart with its cursor and content', async (t) => {
  const storageDomain = createFakeStorageDomain();
  const clock = () => new Date(Date.parse(CAPTURED_AT)).toISOString();
  const first = await openEcpanMemoStore(storageDomain, { now: clock });
  const recorder = createEcpanMemoSidecar({
    store: first, logger: { warn() {} }, now: () => Date.parse(CAPTURED_AT), resolveBotId,
  });
  await recorder.handle(frame(normalized({ messageId: 'm-1' })));
  await recorder.handle(frame(normalized({ messageId: 'm-2', providerMessageId: 'pm-2' })));
  await recorder.ack({ botId: BOT_ID, seq: 1 });
  await recorder.close();
  await first.close();
  assert.equal(storageDomain.domains.get(ECPAN_MEMO_DOMAIN_NAME).closed, true);

  const reopened = await openEcpanMemoStore(storageDomain, { now: clock });
  const rerecorder = createEcpanMemoSidecar({
    store: reopened, logger: { warn() {} }, now: () => Date.parse(CAPTURED_AT), resolveBotId,
  });
  t.after(async () => {
    await rerecorder.close();
    await reopened.close();
  });
  const page = await reopened.readPage({ botId: BOT_ID });
  assert.deepEqual(page.items.map((item) => item.seq), [2], 'the acknowledgement survived');
  await rerecorder.handle(frame(normalized({ messageId: 'm-3', providerMessageId: 'pm-3' })));
  const after = await reopened.readPage({ botId: BOT_ID, afterSeq: 2 });
  assert.deepEqual(after.items.map((item) => item.seq), [3], 'the cursor continued instead of restarting');
});

test('a unit without a global document keeps its cursor in the meta table', async (t) => {
  const storageDomain = createFakeStorageDomain();
  storageDomain.global = false;
  const memoStore = await openEcpanMemoStore(storageDomain);
  t.after(() => memoStore.close());
  assert.equal(memoStore.counterSource, 'meta', 'the fallback must be observable');
  const sidecar = createEcpanMemoSidecar({
    store: memoStore, logger: { warn() {} }, now: () => Date.parse(CAPTURED_AT), resolveBotId,
  });
  t.after(() => sidecar.close());
  await sidecar.handle(frame(normalized({ messageId: 'm-1' })));
  await sidecar.handle(frame(normalized({ messageId: 'm-2', providerMessageId: 'pm-2' })));
  const page = await sidecar.list({ botId: BOT_ID, afterSeq: 0 });
  assert.deepEqual(page.items.map((item) => item.seq), [1, 2]);
  assert.deepEqual(await memoStore.ack({ botId: BOT_ID, seq: 2 }), { botId: BOT_ID, consumer: 'rdmgmt', seq: 2 });
  assert.equal((await sidecar.status()).counter, 'meta');
});

test('switching the cursor home never rewinds the sequence', async (t) => {
  const storageDomain = createFakeStorageDomain();
  const clock = () => new Date(Date.parse(CAPTURED_AT)).toISOString();
  const first = await openEcpanMemoStore(storageDomain, { now: clock });
  const recorder = createEcpanMemoSidecar({
    store: first, logger: { warn() {} }, now: () => Date.parse(CAPTURED_AT), resolveBotId,
  });
  assert.equal(first.counterSource, 'global');
  await recorder.handle(frame(normalized({ messageId: 'm-1' })));
  await recorder.handle(frame(normalized({ messageId: 'm-2', providerMessageId: 'pm-2' })));
  await recorder.close();
  await first.close();

  // The backend stops exposing `global` (a downgrade, or a unit that never had it).
  storageDomain.global = false;
  const reopened = await openEcpanMemoStore(storageDomain, { now: clock });
  const rerecorder = createEcpanMemoSidecar({
    store: reopened, logger: { warn() {} }, now: () => Date.parse(CAPTURED_AT), resolveBotId,
  });
  t.after(async () => {
    await rerecorder.close();
    await reopened.close();
  });
  assert.equal(reopened.counterSource, 'meta');
  await rerecorder.handle(frame(normalized({ messageId: 'm-3', providerMessageId: 'pm-3' })));
  const page = await rerecorder.list({ botId: BOT_ID, afterSeq: 2 });
  assert.deepEqual(page.items.map((item) => item.seq), [3], 'the meta ledger kept the sequence monotonic');
});

test('a meta-only medium survives purge, restart and keeps its counter source', async (t) => {
  const storageDomain = createFakeStorageDomain();
  storageDomain.global = false;
  const clock = () => new Date(Date.parse(CAPTURED_AT)).toISOString();
  const store = await openEcpanMemoStore(storageDomain, { now: clock });
  const sidecar = createEcpanMemoSidecar({
    store, logger: { warn() {} }, now: () => Date.parse(CAPTURED_AT), resolveBotId,
  });
  assert.equal((await sidecar.status()).available, true);
  await sidecar.handle(frame(normalized({ messageId: 'm-1' })));
  await sidecar.handle(frame(normalized({ messageId: 'm-2', providerMessageId: 'pm-2' })));
  // Purge the newest row: the burned seq must stay burned even without `global`.
  await store.fence({ botId: BOT_ID, sourceMessageKeys: [`${BOT_ID}:u1001:m-2`] });
  await sidecar.handle(frame(normalized({ messageId: 'm-3', providerMessageId: 'pm-3' })));
  assert.deepEqual(
    (await sidecar.list({ botId: BOT_ID, afterSeq: 0 })).items.map((item) => item.seq),
    [1, 3],
  );
  // The ack bound uses the same counter as the writer, so a purged row stays ackable.
  assert.deepEqual(await store.ack({ botId: BOT_ID, seq: 2 }), { botId: BOT_ID, consumer: 'rdmgmt', seq: 2 });
  assert.deepEqual(await store.ack({ botId: BOT_ID, seq: 3 }), { botId: BOT_ID, consumer: 'rdmgmt', seq: 3 });
  await sidecar.close();
  await store.close();

  const reopened = await openEcpanMemoStore(storageDomain, { now: clock });
  const rerecorder = createEcpanMemoSidecar({
    store: reopened, logger: { warn() {} }, now: () => Date.parse(CAPTURED_AT), resolveBotId,
  });
  t.after(async () => {
    await rerecorder.close();
    await reopened.close();
  });
  assert.equal(reopened.counterSource, 'meta');
  await rerecorder.handle(frame(normalized({ messageId: 'm-4', providerMessageId: 'pm-4' })));
  assert.deepEqual(
    (await rerecorder.list({ botId: BOT_ID, afterSeq: 3 })).items.map((item) => item.seq),
    [4],
    'the meta ledger continued across a restart',
  );
  // The acknowledgement survived, so a consumer resumes exactly where it stopped.
  assert.deepEqual((await rerecorder.list({ botId: BOT_ID })).items.map((item) => item.seq), [4]);
});

test('a meta-ledger ahead of an empty global document never reuses a seq', async (t) => {
  const storageDomain = createFakeStorageDomain();
  const clock = () => new Date(Date.parse(CAPTURED_AT)).toISOString();
  // The dangerous state: the fallback ran first (meta 3), and the global document
  // is readable again but still says 0.
  storageDomain.media.set(ECPAN_MEMO_DOMAIN_NAME, {
    tables: new Map([
      ['memo', new Map()],
      ['ack', new Map()],
      ['fence', new Map()],
      ['meta', new Map([['seq', { version: 1, seq: 3 }]])],
    ]),
    global: { version: 1, seq: 0 },
  });
  const store = await openEcpanMemoStore(storageDomain, { now: clock });
  const sidecar = createEcpanMemoSidecar({
    store, logger: { warn() {} }, now: () => Date.parse(CAPTURED_AT), resolveBotId,
  });
  t.after(async () => {
    await sidecar.close();
    await store.close();
  });
  const medium = storageDomain.media.get(ECPAN_MEMO_DOMAIN_NAME);
  assert.deepEqual(medium.global, { version: 1, seq: 3 }, 'the open converges both homes');
  await sidecar.handle(frame(normalized()));
  assert.deepEqual(
    (await sidecar.list({ botId: BOT_ID, afterSeq: 3 })).items.map((item) => item.seq),
    [4],
    'the next seq must be at least 4',
  );
  // Both homes are written, so a later switch in either direction stays safe.
  assert.deepEqual(medium.tables.get('meta').get('seq'), { version: 1, seq: 4 });
  assert.deepEqual(medium.global, { version: 1, seq: 4 });
  // The acknowledgement bound uses the same counter as the writer.
  assert.deepEqual(await store.ack({ botId: BOT_ID, seq: 4 }), { botId: BOT_ID, consumer: 'rdmgmt', seq: 4 });
  await assert.rejects(store.ack({ botId: BOT_ID, seq: 5 }),
    (error) => error.code === 'ecpan-memo-invalid');
});

test('an existing three-table unit keeps its count when the fourth table is added', async (t) => {
  const storageDomain = createFakeStorageDomain();
  const clock = () => new Date(Date.parse(CAPTURED_AT)).toISOString();
  // A unit written before this change: the three business tables plus the global
  // document, and no `meta` ledger at all.
  storageDomain.media.set(ECPAN_MEMO_DOMAIN_NAME, {
    tables: new Map([['memo', new Map()], ['ack', new Map()], ['fence', new Map()]]),
    global: { version: 1, seq: 5 },
  });
  // Adding a table is a compatible extension: the domain version stays 1 and no
  // `compatibleVersions` window is needed or declared.
  assert.equal(ECPAN_MEMO_DOMAIN.version, 1);
  assert.equal(ECPAN_MEMO_DOMAIN.compatibleVersions, undefined);
  const store = await openEcpanMemoStore(storageDomain, { now: clock });
  const sidecar = createEcpanMemoSidecar({
    store, logger: { warn() {} }, now: () => Date.parse(CAPTURED_AT), resolveBotId,
  });
  t.after(async () => {
    await sidecar.close();
    await store.close();
  });
  assert.equal(store.counterSource, 'global', 'an existing global document stays authoritative');
  const medium = storageDomain.media.get(ECPAN_MEMO_DOMAIN_NAME);
  // The new ledger is converged to the existing count, never seeded to 0.
  assert.deepEqual(medium.tables.get('meta').get('seq'), { version: 1, seq: 5 });
  await sidecar.handle(frame(normalized()));
  assert.deepEqual((await sidecar.list({ botId: BOT_ID, afterSeq: 5 })).items.map((item) => item.seq), [6]);
  assert.equal((await sidecar.status()).counter, 'global');
});

test('status stops claiming availability once the sidecar is closed', async (t) => {
  const { sidecar } = await mount(t);
  await sidecar.handle(frame(normalized()));
  assert.equal((await sidecar.status()).available, true);
  await sidecar.close();
  const status = await sidecar.status();
  assert.equal(status.available, false);
  assert.equal(status.counter, null);
  assert.equal(status.storedCount, null);
  assert.equal(status.capturedCount, 1, 'what it did capture is still reported');
  await assert.rejects(sidecar.list({ botId: BOT_ID, afterSeq: 0 }),
    (error) => error.code === 'ecpan-memo-unavailable');
});

test('a unit with no cursor home at all is refused', async () => {
  const storageDomain = {
    async open() {
      return {
        closed: false,
        get global() { throw new Error('no global handle'); },
        table() { throw new Error('unknown table'); },
        async close() {},
      };
    },
  };
  await assert.rejects(
    openEcpanMemoStore(storageDomain),
    (error) => error.code === 'ecpan-memo-store-unavailable',
  );
});

test('a throwing global handle falls back instead of failing the open', async (t) => {
  const storageDomain = createFakeStorageDomain();
  storageDomain.global = 'throw';
  const memoStore = await openEcpanMemoStore(storageDomain);
  t.after(() => memoStore.close());
  assert.equal(memoStore.counterSource, 'meta', 'a broken handle must not disable the outbox');
  const sidecar = createEcpanMemoSidecar({
    store: memoStore, logger: { warn() {} }, now: () => Date.parse(CAPTURED_AT), resolveBotId,
  });
  t.after(() => sidecar.close());
  await sidecar.handle(frame(normalized()));
  assert.deepEqual((await sidecar.list({ botId: BOT_ID, afterSeq: 0 })).items.map((item) => item.seq), [1]);
});

test('opening the unit materializes its cursor before any message arrives', async (t) => {
  const storageDomain = createFakeStorageDomain();
  const memoStore = await openEcpanMemoStore(storageDomain);
  t.after(() => memoStore.close());
  const medium = storageDomain.media.get(ECPAN_MEMO_DOMAIN_NAME);
  assert.equal(medium.tables.get('meta').size, 1, 'the cursor row exists on an idle unit');
  assert.deepEqual(medium.global, { version: 1, seq: 0 }, 'both cursor homes are seeded');
  assert.equal((await memoStore.count()), 0);
  assert.equal(await memoStore.materialize(), false, 'an already seeded unit is not rewritten');
});

test('a medium that refuses the seed write fails while loading', async (t) => {
  const storageDomain = createFakeStorageDomain();
  const open = storageDomain.open.bind(storageDomain);
  storageDomain.open = async (spec) => {
    const domain = await open(spec);
    return {
      ...domain,
      table(name) {
        const table = domain.table(name);
        if (name !== 'meta') return table;
        return {
          ...table,
          async put() { throw new Error('read-only medium'); },
        };
      },
      async close() { return domain.close(); },
    };
  };
  await assert.rejects(
    openEcpanMemoStore(storageDomain),
    (error) => /read-only medium/u.test(error.message),
  );
});

test('status is repeatable, side-effect free and leaks nothing', async (t) => {
  const { sidecar, storageDomain } = await mount(t);
  await sidecar.handle(frame(normalized()));
  const media = storageDomain.media.get(ECPAN_MEMO_DOMAIN_NAME);
  const sizes = () => [...media.tables].map(([name, rows]) => `${name}:${rows.size}`).join(',');
  const before = sizes();
  const first = await sidecar.status();
  const second = await sidecar.status();
  assert.deepEqual(second, first, 'status must be a pure read');
  assert.deepEqual(Object.keys(first).sort(),
    ['available', 'capturedCount', 'counter', 'storedCount', 'version']);
  // Nothing from the stored record may leak through the diagnostic surface.
  const flat = JSON.stringify(first);
  assert.doesNotMatch(flat, /payload|我|附件|base64|secret|token/iu);
  assert.equal(sizes(), before, 'status must not write to the unit');
});

test('an unavailable memo unit fails loudly and captures nothing', async (t) => {
  const warnings = [];
  const sidecar = createEcpanMemoSidecar({
    store: null,
    failure: { code: 'ecpan-memo-store-unavailable', message: 'the unit could not be opened' },
    logger: { warn: (...args) => warnings.push(args) },
    now: () => Date.parse(CAPTURED_AT),
    resolveBotId,
  });
  await sidecar.handle(frame(normalized()));
  assert.equal(warnings.length, 0, 'a disabled capture is not a per-message failure');
  await assert.rejects(sidecar.list({ botId: BOT_ID, afterSeq: 0 }),
    (error) => error.code === 'ecpan-memo-unavailable'
      && error.reason.code === 'ecpan-memo-store-unavailable'
      && /could not be opened/u.test(error.message));
  await assert.rejects(sidecar.ack({ botId: BOT_ID, seq: 1 }),
    (error) => error.code === 'ecpan-memo-unavailable'
      && error.reason.code === 'ecpan-memo-store-unavailable');
  const status = await sidecar.status();
  assert.equal(status.available, false);
  assert.equal(status.counter, null);
  assert.equal(status.storedCount, null);
  assert.equal(status.capturedCount, 0);
  assert.deepEqual(status.lastError, {
    code: 'ecpan-memo-store-unavailable',
    message: 'the unit could not be opened',
  });
});

test('status reports availability, cursor home and counts', async (t) => {
  const { sidecar } = await mount(t);
  const empty = await sidecar.status();
  assert.deepEqual(empty, {
    version: 1, available: true, counter: 'global', capturedCount: 0, storedCount: 0,
  });
  await sidecar.handle(frame(normalized({ messageId: 'm-1' })));
  await sidecar.handle(frame(normalized({ messageId: 'm-1' })), {});
  const filled = await sidecar.status();
  assert.equal(filled.available, true);
  assert.equal(filled.counter, 'global');
  assert.equal(filled.storedCount, 1, 'the unit is the authoritative row count');
  assert.equal(filled.capturedCount, 2, 'both capture calls completed');
  assert.equal(filled.lastError, undefined);
});

test('a capture failure is visible in status and never breaks receive', async (t) => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const sidecar = createEcpanMemoSidecar({
    store: { record: async () => { throw new Error('write refused'); } },
    logger: { warn() {} },
    now: () => Date.parse(CAPTURED_AT),
    resolveBotId,
  });
  sidecar.attach(ctx);
  await ctx.parallel('satori/receive', frame(normalized()));
  const status = await sidecar.status();
  assert.equal(status.available, true, 'the unit itself is still open');
  assert.deepEqual(status.lastError, {
    code: 'ecpan-memo-capture-failed',
    message: 'write refused',
  });
  await sidecar.close();
});

test('status reports a malformed frame instead of hiding it', async (t) => {
  const { sidecar } = await mount(t);
  await sidecar.handle(frame(normalized({ senderId: '' })));
  const status = await sidecar.status();
  assert.equal(status.available, true);
  assert.equal(status.storedCount, 0);
  // The underlying code is kept: "malformed frame" and "write failed" are
  // different operator problems.
  assert.equal(status.lastError.code, 'ecpan-memo-invalid');
  assert.match(status.lastError.message, /senderId/u);
});

test('page and ack inputs are validated', async (t) => {
  const { sidecar } = await mount(t);
  await assert.rejects(sidecar.list({ botId: BOT_ID, afterSeq: 0, limit: 0 }),
    (error) => error.code === 'ecpan-memo-invalid');
  await assert.rejects(sidecar.list({ botId: BOT_ID, afterSeq: 0, limit: 501 }),
    (error) => error.code === 'ecpan-memo-invalid');
  await assert.rejects(sidecar.list({ botId: BOT_ID, afterSeq: -1 }),
    (error) => error.code === 'ecpan-memo-invalid');
  await assert.rejects(sidecar.list({ botId: '', afterSeq: 0 }),
    (error) => error.code === 'ecpan-memo-invalid');
  await assert.rejects(sidecar.ack({ botId: BOT_ID, seq: -1 }),
    (error) => error.code === 'ecpan-memo-invalid');
  await assert.rejects(sidecar.list('nope'), (error) => error.code === 'ecpan-memo-invalid');
  await assert.rejects(sidecar.ack([1]), (error) => error.code === 'ecpan-memo-invalid');
});

test('the sidecar validates its dependencies', async () => {
  assert.throws(() => createEcpanMemoSidecar({ now: 'soon' }), TypeError);
  assert.throws(() => createEcpanMemoSidecar({ platformId: '' }), TypeError);
  assert.throws(() => createEcpanMemoSidecar({ resolveBotId: 'bot' }), TypeError);
  const sidecar = createEcpanMemoSidecar();
  assert.throws(() => sidecar.attach(null), TypeError);
  assert.equal(sidecar.version, 1);
});

test('capture stops once the sidecar is closed', async (t) => {
  const { sidecar, memoStore } = await mount(t);
  await sidecar.handle(frame(normalized({ messageId: 'm-1' })));
  await sidecar.close();
  await sidecar.handle(frame(normalized({ messageId: 'm-2', providerMessageId: 'pm-2' })));
  assert.equal((await memoStore.readPage({ botId: BOT_ID, afterSeq: 0 })).items.length, 1);
  await assert.rejects(sidecar.list({ botId: BOT_ID, afterSeq: 0 }),
    (error) => error.code === 'ecpan-memo-unavailable');
});

test('the service exposes memo v1 next to the frozen contract surface', async (t) => {
  const { memoStore, sidecar } = await mount(t);
  const service = createEcpanMessaging({
    registry: createEcpanProviderRegistry(),
    imConnector: { list: () => [] },
    store: { listTargets: () => [], readTarget: () => null },
    memo: sidecar,
    logger: { warn() {} },
    now: () => Date.parse(CAPTURED_AT),
  });
  t.after(() => service.close());
  await sidecar.handle(frame(normalized()));
  assert.equal(Object.isFrozen(service), true);
  assert.equal(service.contractVersion, 1);
  assert.equal(service.receiptVersion, 1);
  assert.equal(service.memo.version, 1);
  assert.equal(Object.isFrozen(service.memo), true);
  assert.equal(typeof service.memo.list, 'function');
  assert.equal(typeof service.memo.ack, 'function');
  assert.equal(typeof service.memo.status, 'function');
  assert.equal((await service.memo.status()).available, true);
  const page = await service.memo.list({ botId: BOT_ID, consumer: 'rdmgmt', afterSeq: 0 });
  assert.equal(page.items.length, 1);
  assert.deepEqual(await service.memo.ack({ botId: BOT_ID, consumer: 'rdmgmt', seq: page.nextSeq }),
    { botId: BOT_ID, consumer: 'rdmgmt', seq: 1 });
  assert.ok(memoStore);
});

test('a service without a memo sidecar fails memo calls explicitly', async (t) => {
  const { memoStore } = await mount(t);
  const service = createEcpanMessaging({
    registry: createEcpanProviderRegistry(),
    imConnector: { list: () => [] },
    store: { listTargets: () => [], readTarget: () => null },
    logger: { warn() {} },
    now: () => Date.parse(CAPTURED_AT),
  });
  t.after(() => service.close());
  assert.equal(service.memo.version, 1);
  const status = await service.memo.status();
  assert.equal(status.available, false, 'a missing sidecar must be reported, not thrown');
  assert.deepEqual(status.lastError, {
    code: 'ecpan-memo-unavailable',
    message: 'The Ecpan memo sidecar is not attached to this service.',
  });
  await assert.rejects(service.memo.list({ botId: BOT_ID, afterSeq: 0 }),
    (error) => error.code === 'ecpan-memo-unavailable');
  await assert.rejects(service.memo.ack({ botId: BOT_ID, seq: 1 }),
    (error) => error.code === 'ecpan-memo-unavailable');
  assert.ok(memoStore);
});

test('the projection rejects a record without a capture time', async () => {
  assert.throws(() => publicMemoItem({
    seq: 1,
    sourceMessageKey: `${BOT_ID}:u1001:m-1`,
    botId: BOT_ID,
    messageId: 'm-1',
    chatId: 'u1001',
    kind: 'direct',
    mentionKind: 'direct',
    originalContent: 'hi',
    capturedAt: 'not-a-time',
  }), (error) => error.code === 'ecpan-memo-invalid');
});

test('record keys are content-addressed and stable', async () => {
  const key = ecpanMemoKey(BOT_ID, 'u1001', 'm-1');
  assert.equal(key, ecpanMemoKey(BOT_ID, 'u1001', 'm-1'));
  assert.notEqual(key, ecpanMemoKey(BOT_ID, 'u1001', 'm-2'));
  assert.notEqual(key, ecpanMemoKey(OTHER_BOT_ID, 'u1001', 'm-1'));
  assert.match(key, /^[a-f0-9]{64}$/u);
});

test('the plugin opens the memo unit and captures through the real receive event', async (t) => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const storageDomain = createFakeStorageDomain();
  const connector = {
    platforms: [],
    registerPlatform(platform) {
      connector.platforms.push(platform.id);
      return () => {};
    },
    list: () => [{ id: BOT_ID, platform: 'ecpan', satoriId: BOT_SATORI, access: { chats: ['u1000'] } }],
    state: () => ({ kind: 'running' }),
  };
  ctx.provide('imConnector', connector);
  ctx.provide('im', { outputs: { register: () => () => {} }, sessions: {} });
  ctx.provide('storageDomain', storageDomain);
  ctx.provide('http', {});
  const fiber = await ctx.plugin({
    name: 'ecpan-connector-memo-under-test',
    inject: ['imConnector', 'http'],
    apply: applyEcpanConnector,
  });
  t.after(() => fiber.dispose());
  const service = ctx.get('ecpanMessaging');
  assert.ok(service, 'the plugin must publish ctx.ecpanMessaging');
  assert.equal(service.memo.version, 1);
  assert.equal(storageDomain.domains.has(ECPAN_MEMO_DOMAIN_NAME), true, 'the memo unit is opened while loading');
  // An unadmitted chat (`access.chats` names u1000 only) is still captured.
  await ctx.parallel('satori/receive', frame(normalized({ conversationId: 'u4242', senderId: 'u4242' })));
  const page = await service.memo.list({ botId: BOT_ID, consumer: 'rdmgmt', afterSeq: 0 });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].chatId, 'u4242');
  assert.equal(page.items[0].botId, BOT_ID);
  assert.deepEqual(
    await service.memo.ack({ botId: BOT_ID, consumer: 'rdmgmt', seq: page.nextSeq }),
    { botId: BOT_ID, consumer: 'rdmgmt', seq: 1 },
  );
  await fiber.dispose();
  assert.equal(ctx.get('ecpanMessaging'), undefined, 'disposing the plugin withdraws the service');
});

test('a memo unit that fails to open degrades visibly and leaves the service intact', async (t) => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const storageDomain = createFakeStorageDomain();
  // The messaging unit opens; the memo unit is refused by the backend.
  storageDomain.failOn.add(ECPAN_MEMO_DOMAIN_NAME);
  const warnings = [];
  const connector = {
    platforms: [],
    registerPlatform(platform) {
      connector.platforms.push(platform.id);
      return () => {};
    },
    list: () => [{ id: BOT_ID, platform: 'ecpan', satoriId: BOT_SATORI, access: { chats: [] } }],
    state: () => ({ kind: 'running' }),
  };
  ctx.provide('imConnector', connector);
  ctx.provide('im', { outputs: { register: () => () => {} }, sessions: {} });
  ctx.provide('storageDomain', storageDomain);
  ctx.provide('http', {});
  ctx.logger.warn = (...args) => warnings.push(args);
  const fiber = await ctx.plugin({
    name: 'ecpan-connector-memo-degraded-under-test',
    inject: ['imConnector', 'http'],
    apply: applyEcpanConnector,
  });
  t.after(() => fiber.dispose());
  const service = ctx.get('ecpanMessaging');
  assert.ok(service, 'a broken memo unit must not take the service down');
  assert.equal(storageDomain.domains.has(ECPAN_MEMO_DOMAIN_NAME), false);
  const status = await service.memo.status();
  assert.equal(status.available, false);
  assert.equal(status.storedCount, null);
  assert.equal(status.lastError.code, 'ecpan-memo-unavailable');
  assert.match(status.lastError.message, /ecpan_memo/u);
  await assert.rejects(
    service.memo.list({ botId: BOT_ID, afterSeq: 0 }),
    (error) => error.code === 'ecpan-memo-unavailable'
      && /ecpan_memo/u.test(error.message)
      && error.reason.code === 'ecpan-memo-unavailable',
  );
  // Sends, targets and receipts are untouched by the failed memo unit.
  assert.deepEqual((await service.listBots()).map((bot) => bot.botId), [BOT_ID]);
  assert.deepEqual(await service.listTargets(BOT_ID), []);
  assert.ok(warnings.some(([message]) => /memo unit could not be opened/u.test(String(message))));
  // A degraded capture is not an error per frame.
  await ctx.parallel('satori/receive', frame(normalized()));
});

test('the page contract matches the rdmgmt acknowledgement loop', async (t) => {
  const { sidecar, memoStore } = await mount(t);
  for (const index of [1, 2, 3, 4, 5]) {
    await sidecar.handle(frame(normalized({ messageId: `m-${index}`, providerMessageId: `pm-${index}` })));
  }
  // The validation rdmgmt applies to every page (`src/memo.mjs` `validatePage`).
  const validatePage = (page, afterSeq) => {
    assert.ok(Array.isArray(page.items));
    assert.ok(Number.isSafeInteger(page.nextSeq));
    assert.ok(page.nextSeq >= afterSeq);
    assert.equal(typeof page.hasMore, 'boolean');
    if (page.items.length > 0) assert.ok(page.nextSeq > afterSeq, 'the cursor must advance');
    if (page.hasMore) assert.ok(page.nextSeq > afterSeq);
    for (const item of page.items) {
      assert.ok(Number.isSafeInteger(item.seq));
      assert.ok(item.seq > afterSeq && item.seq <= page.nextSeq);
    }
  };
  let afterSeq = 0;
  const pages = [];
  for (let guard = 0; guard < 10; guard += 1) {
    const page = await sidecar.list({ botId: BOT_ID, consumer: 'rdmgmt', afterSeq, limit: 2 });
    validatePage(page, afterSeq);
    pages.push(page.items.map((item) => item.seq));
    await memoStore.ack({ botId: BOT_ID, consumer: 'rdmgmt', seq: page.nextSeq });
    afterSeq = page.nextSeq;
    if (!page.hasMore) break;
  }
  assert.deepEqual(pages, [[1, 2], [3, 4], [5]]);
  const empty = await sidecar.list({ botId: BOT_ID, consumer: 'rdmgmt' });
  validatePage(empty, afterSeq);
  assert.deepEqual(empty.items, []);
  assert.equal(empty.nextSeq, afterSeq, 'an exhausted outbox keeps the cursor still');
});

test('a traced (proxied) bot still identifies the platform and owner', async (t) => {
  const { sidecar } = await mount(t);
  // Cordis hands listeners a traced proxy of `session.bot` (bot.ts compares ids
  // for that reason), so capture must read fields, never object identity.
  const bot = new Proxy({ id: BOT_SATORI, platform: 'ecpan' }, {});
  const session = new Proxy({
    type: 'message',
    bot,
    raw: normalized(),
    message: { sender: { id: 'u1001', isBot: false } },
  }, {});
  await sidecar.handle(session);
  const { items } = await sidecar.list({ botId: BOT_ID, afterSeq: 0 });
  assert.equal(items.length, 1);
  assert.equal(items[0].botId, BOT_ID);
});

test('removing the listener stops capture', async (t) => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const { sidecar } = await mount(t);
  const detach = sidecar.attach(ctx);
  await ctx.parallel('satori/receive', frame(normalized({ messageId: 'm-1' })));
  detach();
  await ctx.parallel('satori/receive', frame(normalized({ messageId: 'm-2', providerMessageId: 'pm-2' })));
  const { items } = await sidecar.list({ botId: BOT_ID, afterSeq: 0 });
  assert.deepEqual(items.map((item) => item.messageId), ['m-1']);
});
