import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Context } from '@deepseek-ai/cordis';
import { Satori } from '@deepseek-ai/cordis-plugin-im-core';
import { ImConnector } from '@deepseek-ai/dsh-im-connector';
import { apply as applyEcpanConnector } from '../../src/official/index.mjs';
import { createEcpanMessaging } from '../../src/official/messaging.mjs';
import { ECPAN_MESSAGING_DOMAIN, openEcpanMessagingStore } from '../../src/official/messaging-store.mjs';
import { createEcpanProviderRegistry } from '../../src/official/provider-registry.mjs';
import { mountFakeProvider } from './helpers/fake-provider.mjs';

const BOT_ID = 'bot-0123456789ab';
const OTHER_BOT_ID = 'bot-ba9876543210';
const BOT_SATORI = 'ecpan:local-0123456789abcdef01234567';
const OTHER_SATORI = 'ecpan:local-fedcba9876543210fedcba98';
const TARGET_ID = 'u1001';
const OTHER_TARGET_ID = 'u2002';
const KEY = 'direct:0123456789abcdef0123456789abcdef01234567:u1001';
const AT = '2026-01-01T00:00:00.000Z';

/**
 * The official storageDomain form, reduced to the surface this package uses.
 *
 * Records are validated by the unit's own value schemas on write and the medium
 * survives a close/reopen, so a test proves the persisted shape rather than only
 * the in-memory one.
 */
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
      // Mirrors the per-record backend: every key becomes a path segment.
      if (!/^[a-zA-Z0-9_-]+$/u.test(key)) throw new Error(`invalid record key ${key}`);
      records.set(key, structuredClone(schema.parse(value)));
    },
    async delete(key) {
      return records.delete(key);
    },
  };
}

function createConnector(bots, states = {}) {
  return {
    list: () => bots,
    state(id) {
      const state = states[id];
      if (state instanceof Error) throw state;
      return state ?? { kind: 'running', status: 1 };
    },
  };
}

function ecpanBot(id, satoriId, label = 'Ecpan bot') {
  return {
    id,
    platform: 'ecpan',
    label,
    appId: 'local-0123456789abcdef01234567',
    satoriId,
    options: {},
    enabled: true,
    access: { chats: [], users: [], writable: false },
    createdAt: 1,
    updatedAt: 1,
  };
}

/** A provider double that records every call in the order the service made it. */
class FakeMessagingProvider {
  constructor({ contacts = null, history = null, ready = true } = {}) {
    this.contacts = contacts ?? { contacts: [], complete: true, hasMore: false };
    this.history = history;
    this.ready = ready;
    this.sends = [];
    this.histories = [];
    this.contactSearches = [];
    this.sendBehaviors = [];
    this.sequence = 0;
    this.order = [];
  }

  status() {
    return { ready: this.ready };
  }

  async searchContacts(request) {
    this.contactSearches.push(request);
    return this.contacts;
  }

  async sendMessage(request) {
    this.sends.push(request);
    this.order.push(`send:${request.text}`);
    const behavior = this.sendBehaviors.shift();
    if (behavior instanceof Error) throw behavior;
    if (typeof behavior === 'function') return behavior(request);
    if (behavior !== undefined) return behavior;
    const messageId = `provider-message-${++this.sequence}`;
    return {
      outcome: 'sent',
      messageId,
      providerMessageIds: [messageId],
      verifiedInHistory: true,
      sentAt: 1_700_000_000_001,
      completedAt: '2026-01-01T00:00:01.000Z',
    };
  }

  async readHistory(request) {
    this.histories.push(request);
    if (this.history instanceof Error) throw this.history;
    if (typeof this.history === 'function') return this.history(request);
    return this.history ?? { messages: [], bEnd: true };
  }
}

async function mount(t, {
  bots = [ecpanBot(BOT_ID, BOT_SATORI)],
  states = {},
  providers = {},
  storageDomain = createFakeStorageDomain(),
  targets = [],
  store: storeOverride = null,
  logger = { warn() {} },
  now = () => Date.parse(AT),
} = {}) {
  const registry = createEcpanProviderRegistry();
  for (const [satoriId, provider] of Object.entries(providers)) {
    registry.register(satoriId, () => provider);
  }
  const store = storeOverride ?? await openEcpanMessagingStore(storageDomain);
  const service = createEcpanMessaging({
    registry,
    imConnector: createConnector(bots, states),
    storageDomain,
    store,
    logger,
    now,
  });
  t.after(async () => {
    await service.close();
    await store.close();
  });
  for (const target of targets) await store.writeTarget(target);
  return { service, registry, store, storageDomain, providers };
}

function targetRecord(botId = BOT_ID, targetId = TARGET_ID, overrides = {}) {
  return {
    botId,
    targetId,
    kind: 'user',
    name: '张三',
    route: { chatId: targetId },
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  };
}

function contact(userId, name, extra = {}) {
  return {
    userId, name, label: `${name}（138****0000）`, deptName: '研发中心', kind: 'user', ...extra,
  };
}

const ATTACHMENT_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489'
  + '0000000a49444154789c6360000002000154a24f5f0000000049454e44ae426082',
  'hex',
);

const ATTACHMENT = Object.freeze({
  kind: 'image',
  fileName: 'chart.png',
  mediaType: 'image/png',
  contentBase64: ATTACHMENT_BYTES.toString('base64'),
});

function attachmentExpectation(attachment = ATTACHMENT) {
  const bytes = Buffer.from(attachment.contentBase64, 'base64');
  return { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

function providerAttachmentReport(attachment = ATTACHMENT, messageId = 'file-1') {
  const expected = attachmentExpectation(attachment);
  return {
    kind: attachment.kind,
    fileName: attachment.fileName,
    mediaType: attachment.mediaType,
    size: expected.size,
    sha256: expected.sha256,
    messageId,
    providerMessageIds: [messageId],
    verifiedInHistory: true,
  };
}

function sentAttachmentReceipt({ text = null, messages = [], attachments = [] } = {}) {
  return {
    outcome: 'sent',
    startedAt: AT,
    completedAt: '2026-01-01T00:00:02.000Z',
    messageId: messages.at(-1) ?? null,
    providerMessageIds: [...messages],
    verifiedInHistory: true,
    text,
    attachments,
  };
}

test('service publishes the frozen v1 contract with the facade surface', async (t) => {
  const { service } = await mount(t, { providers: { [BOT_SATORI]: new FakeMessagingProvider() } });
  assert.equal(service.contractVersion, 1);
  assert.equal(service.receiptVersion, 1);
  assert.equal(Object.isFrozen(service), true);
  for (const method of ['listBots', 'listTargets', 'resolveTarget', 'createTarget', 'sendText',
    'sendAttachments', 'getReceipt', 'listRecentMessages', 'searchContacts', 'searchContactsDetailed']) {
    assert.equal(typeof service[method], 'function', `missing ${method}`);
  }
});

test('listBots reports only ecpan bots with their run-state kind', async (t) => {
  const bots = [
    ecpanBot(BOT_ID, BOT_SATORI),
    { ...ecpanBot('bot-lark', 'lark:app'), platform: 'lark' },
    ecpanBot(OTHER_BOT_ID, OTHER_SATORI),
  ];
  const { service } = await mount(t, {
    bots,
    states: { [BOT_ID]: { kind: 'running' }, [OTHER_BOT_ID]: { kind: 'stopped' } },
    providers: { [BOT_SATORI]: new FakeMessagingProvider() },
  });
  const listed = await service.listBots();
  assert.deepEqual(listed.map((bot) => bot.botId), [BOT_ID, OTHER_BOT_ID]);
  assert.deepEqual(listed.map((bot) => bot.channel), ['ecpan', 'ecpan']);
  assert.deepEqual(listed.map((bot) => bot.satoriId), [BOT_SATORI, OTHER_SATORI]);
  assert.deepEqual(listed.map((bot) => bot.state), ['running', 'stopped']);
  assert.deepEqual(listed.map((bot) => bot.providerAvailable), [true, false]);
});

test('listBots falls back to an unknown state when the connector refuses the id', async (t) => {
  const { service } = await mount(t, { states: { [BOT_ID]: new Error('gone') } });
  const [bot] = await service.listBots();
  assert.equal(bot.state, 'unknown');
});

test('listTargets returns a plain array of the bot ledger', async (t) => {
  const { service } = await mount(t, {
    targets: [targetRecord(), targetRecord(OTHER_BOT_ID, OTHER_TARGET_ID, { name: '李四' })],
  });
  const targets = await service.listTargets(BOT_ID);
  assert.ok(Array.isArray(targets));
  assert.equal(targets.length, 1);
  assert.deepEqual(targets[0], {
    botId: BOT_ID,
    channel: 'ecpan',
    targetId: TARGET_ID,
    kind: 'user',
    name: '张三',
    route: { chatId: TARGET_ID },
    createdAt: AT,
    updatedAt: AT,
  });
});

test('createTarget records a personal direct target once and is idempotent', async (t) => {
  const { service } = await mount(t);
  const input = { targetId: TARGET_ID, name: '张三', kind: 'user', route: { chatId: TARGET_ID } };
  const created = await service.createTarget(BOT_ID, input);
  assert.equal(created.targetId, TARGET_ID);
  assert.equal(created.name, '张三');
  assert.equal(created.route.chatId, TARGET_ID);
  assert.deepEqual(await service.createTarget(BOT_ID, input), created);
  assert.equal((await service.listTargets(BOT_ID)).length, 1);
});

test('createTarget raises target-conflict when the id already routes elsewhere', async (t) => {
  const { service } = await mount(t, { targets: [targetRecord()] });
  await assert.rejects(
    service.createTarget(BOT_ID, {
      targetId: TARGET_ID, name: '张三改名', kind: 'user', route: { chatId: TARGET_ID },
    }),
    (error) => error.code === 'target-conflict',
  );
  const [target] = await service.listTargets(BOT_ID);
  assert.equal(target.name, '张三');
});

test('createTarget refuses group targets and mismatched routes', async (t) => {
  const { service } = await mount(t);
  await assert.rejects(
    service.createTarget(BOT_ID, {
      targetId: TARGET_ID, name: '张三', kind: 'group', route: { chatId: TARGET_ID },
    }),
    (error) => error.code === 'invalid-target',
  );
  await assert.rejects(
    service.createTarget(BOT_ID, {
      targetId: TARGET_ID, name: '张三', kind: 'user', route: { chatId: OTHER_TARGET_ID },
    }),
    (error) => error.code === 'invalid-target',
  );
  await assert.rejects(
    service.createTarget(BOT_ID, {
      targetId: TARGET_ID, name: '  ', kind: 'user', route: { chatId: TARGET_ID },
    }),
    (error) => error.code === 'invalid-target',
  );
});

test('group chats are refused as an unsupported capability', async (t) => {
  const provider = new FakeMessagingProvider();
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider } });
  await assert.rejects(
    service.createTarget(BOT_ID, { targetId: 'g987', name: '项目群', kind: 'user', route: { chatId: 'g987' } }),
    (error) => error.code === 'capability-unavailable',
  );
  await assert.rejects(
    service.listRecentMessages(BOT_ID, 'g987', { count: 5 }),
    (error) => error.code === 'capability-unavailable',
  );
  await assert.rejects(
    service.sendText(BOT_ID, 'g987', '你好', { idempotencyKey: KEY }),
    (error) => error.code === 'capability-unavailable',
  );
  assert.equal(provider.sends.length, 0);
  assert.deepEqual(await service.listTargets(BOT_ID), []);
});

test('createTarget rejects an unknown bot', async (t) => {
  const { service } = await mount(t);
  await assert.rejects(
    service.createTarget('bot-ffffffffffff', {
      targetId: TARGET_ID, name: '张三', kind: 'user', route: { chatId: TARGET_ID },
    }),
    (error) => error.code === 'invalid-target',
  );
});

test('sendText returns the {sent:true} envelope with a sent receipt', async (t) => {
  const provider = new FakeMessagingProvider();
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider }, targets: [targetRecord()] });
  const result = await service.sendText(BOT_ID, TARGET_ID, '早会材料已更新', {
    format: 'plain', idempotencyKey: KEY,
  });
  assert.equal(result.sent, true);
  assert.equal(result.receipt.outcome, 'sent');
  assert.equal(result.receipt.version, 1);
  assert.equal(result.receipt.channel, 'ecpan');
  assert.equal(result.receipt.botId, BOT_ID);
  assert.equal(result.receipt.targetId, TARGET_ID);
  assert.equal(result.receipt.conversationId, TARGET_ID);
  assert.equal(result.receipt.requestId, KEY);
  assert.equal(typeof result.receipt.messageId, 'string');
  assert.deepEqual(result.receipt.providerMessageIds, [result.receipt.messageId]);
  // A text-only receipt carries no media keys (docs/MIGRATION.md §3).
  assert.equal(Object.hasOwn(result.receipt, 'text'), false);
  assert.equal(Object.hasOwn(result.receipt, 'attachments'), false);
  assert.equal(typeof result.receipt.receiptId, 'string');
  assert.equal(result.receipt.startedAt, AT);
});

test('sendText dispatches a first-contact direct message with allowNewSession and a name', async (t) => {
  const provider = new FakeMessagingProvider();
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider }, targets: [targetRecord()] });
  await service.sendText(BOT_ID, TARGET_ID, '你好', { idempotencyKey: KEY });
  assert.equal(provider.sends.length, 1);
  assert.deepEqual(provider.sends[0].target, { chatId: TARGET_ID, name: '张三', allowNewSession: true });
  assert.equal(provider.sends[0].requestId, KEY);
});

test('sendText refuses a recorded target without a contact name and sends nothing', async (t) => {
  const provider = new FakeMessagingProvider();
  const { service } = await mount(t, {
    providers: { [BOT_SATORI]: provider },
    targets: [targetRecord(BOT_ID, TARGET_ID, { name: null })],
  });
  await assert.rejects(
    service.sendText(BOT_ID, TARGET_ID, '你好', { idempotencyKey: KEY }),
    (error) => error.code === 'invalid-target',
  );
  assert.equal(provider.sends.length, 0);
});

test('sendText rejects an unknown target and a target owned by another bot', async (t) => {
  const provider = new FakeMessagingProvider();
  const { service } = await mount(t, {
    bots: [ecpanBot(BOT_ID, BOT_SATORI), ecpanBot(OTHER_BOT_ID, OTHER_SATORI)],
    providers: { [BOT_SATORI]: provider, [OTHER_SATORI]: provider },
    targets: [targetRecord(OTHER_BOT_ID, OTHER_TARGET_ID, { name: '李四' })],
  });
  await assert.rejects(
    service.sendText(BOT_ID, OTHER_TARGET_ID, '你好', { idempotencyKey: KEY }),
    (error) => error.code === 'unknown-target',
  );
  await assert.rejects(
    service.sendText(BOT_ID, 'u9999', '你好', { idempotencyKey: KEY }),
    (error) => error.code === 'unknown-target',
  );
  assert.equal(provider.sends.length, 0);
});

test('sendText requires a well-formed idempotency key before touching the platform', async (t) => {
  const provider = new FakeMessagingProvider();
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider }, targets: [targetRecord()] });
  await assert.rejects(
    service.sendText(BOT_ID, TARGET_ID, '你好', {}),
    (error) => error.code === 'bad-request',
  );
  assert.equal(provider.sends.length, 0);
});

test('replaying one idempotency key returns the stored receipt and sends once', async (t) => {
  const provider = new FakeMessagingProvider();
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider }, targets: [targetRecord()] });
  const first = await service.sendText(BOT_ID, TARGET_ID, '早会材料已更新', { idempotencyKey: KEY });
  const second = await service.sendText(BOT_ID, TARGET_ID, '早会材料已更新', { idempotencyKey: KEY });
  assert.equal(provider.sends.length, 1);
  assert.deepEqual(second, first);
  assert.equal(second.receipt.receiptId, first.receipt.receiptId);
});

test('two callers racing on one idempotency key dispatch exactly once', async (t) => {
  const provider = new FakeMessagingProvider();
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider }, targets: [targetRecord()] });
  const results = await Promise.allSettled([
    service.sendText(BOT_ID, TARGET_ID, '早会材料已更新', { idempotencyKey: KEY }),
    service.sendText(BOT_ID, TARGET_ID, '早会材料已更新', { idempotencyKey: KEY }),
  ]);
  assert.equal(provider.sends.length, 1, 'one approved operation must not become two platform messages');
  const rejected = results.filter((entry) => entry.status === 'rejected');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.code, 'ecpan-send-in-progress');
  assert.equal(results.filter((entry) => entry.status === 'fulfilled').length, 1);
});

test('replaying a settled failure reproduces the code without dispatching again', async (t) => {
  const provider = new FakeMessagingProvider();
  provider.sendBehaviors.push(Object.assign(new Error('rejected'), {
    code: 'ecpan-send-failed', published: 'no',
  }));
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider }, targets: [targetRecord()] });
  await assert.rejects(
    service.sendText(BOT_ID, TARGET_ID, '你好', { idempotencyKey: KEY }),
    (error) => error.code === 'delivery-failed',
  );
  await assert.rejects(
    service.sendText(BOT_ID, TARGET_ID, '你好', { idempotencyKey: KEY }),
    (error) => error.code === 'delivery-failed',
  );
  assert.equal(provider.sends.length, 1);
});

test('reusing an idempotency key with different parameters is a conflict', async (t) => {  const provider = new FakeMessagingProvider();
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider }, targets: [targetRecord()] });
  await service.sendText(BOT_ID, TARGET_ID, '早会材料已更新', { idempotencyKey: KEY });
  await assert.rejects(
    service.sendText(BOT_ID, TARGET_ID, '换了一份材料', { idempotencyKey: KEY }),
    (error) => error.code === 'conflict',
  );
  assert.equal(provider.sends.length, 1);
});

test('sendText fails as ecpan-messaging-unavailable when the adapter is not connected', async (t) => {
  const { service } = await mount(t, { targets: [targetRecord()] });
  await assert.rejects(
    service.sendText(BOT_ID, TARGET_ID, '你好', { idempotencyKey: KEY }),
    (error) => error.code === 'ecpan-messaging-unavailable',
  );
  assert.equal(await service.getReceipt(KEY), null);
});

test('sendText refuses to dispatch through a provider that is not ready', async (t) => {
  const provider = new FakeMessagingProvider({ ready: false });
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider }, targets: [targetRecord()] });
  await assert.rejects(
    service.sendText(BOT_ID, TARGET_ID, '你好', { idempotencyKey: KEY }),
    (error) => error.code === 'ecpan-messaging-unavailable',
  );
  assert.equal(provider.sends.length, 0);
  assert.equal(await service.getReceipt(KEY), null, 'nothing was attempted, so no receipt exists');
});

test('a pre-send failure keeps the operation id usable for a retry', async (t) => {
  const provider = new FakeMessagingProvider();
  provider.sendBehaviors.push(Object.assign(new Error('channel is closed'), { code: 'bot-not-connected' }));
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider }, targets: [targetRecord()] });
  await assert.rejects(
    service.sendText(BOT_ID, TARGET_ID, '你好', { idempotencyKey: KEY }),
    (error) => error.code === 'ecpan-messaging-unavailable',
  );
  assert.equal(provider.sends.length, 1);
  assert.equal(await service.getReceipt(KEY), null, 'a pre-send failure must not settle the ledger');
  const retried = await service.sendText(BOT_ID, TARGET_ID, '你好', { idempotencyKey: KEY });
  assert.equal(retried.sent, true);
  assert.equal(provider.sends.length, 2, 'the same approved operation must be retryable after a pre-send failure');
});

test('sendText maps a provider unknown outcome to send-result-unknown', async (t) => {
  const provider = new FakeMessagingProvider();
  provider.sendBehaviors.push(Object.assign(new Error('outcome unknown'), {
    code: 'ecpan-send-unconfirmed',
    published: 'unknown',
    uncertain: true,
    receipt: {
      outcome: 'unknown',
      startedAt: AT,
      completedAt: '2026-01-01T00:00:01.000Z',
      messageId: null,
      providerMessageIds: [],
      verifiedInHistory: false,
    },
  }));
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider }, targets: [targetRecord()] });
  await assert.rejects(
    service.sendText(BOT_ID, TARGET_ID, '你好', { idempotencyKey: KEY }),
    (error) => error.code === 'send-result-unknown' && error.partial === false,
  );
  const stored = await service.getReceipt(KEY);
  assert.equal(stored.outcome, 'unknown');
  assert.equal(provider.sends.length, 1);
});

test('sendText maps a definite provider rejection to delivery-failed', async (t) => {
  const provider = new FakeMessagingProvider();
  provider.sendBehaviors.push(Object.assign(new Error('rejected'), {
    code: 'ecpan-send-failed', published: 'no',
  }));
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider }, targets: [targetRecord()] });
  await assert.rejects(
    service.sendText(BOT_ID, TARGET_ID, '你好', { idempotencyKey: KEY }),
    (error) => error.code === 'delivery-failed',
  );
  assert.equal(provider.sends.length, 1);
});

test('sendText reports a pre-dispatch cancellation as cancelled', async (t) => {
  const provider = new FakeMessagingProvider();
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider }, targets: [targetRecord()] });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    service.sendText(BOT_ID, TARGET_ID, '你好', { idempotencyKey: KEY, signal: controller.signal }),
    (error) => error.code === 'cancelled',
  );
  assert.equal(provider.sends.length, 0);
});

test('sendAttachments trusts the provider confirmation instead of re-reading history', async (t) => {
  const provider = new FakeMessagingProvider();
  provider.sendBehaviors.push(sentAttachmentReceipt({
    messages: ['file-1'],
    attachments: [providerAttachmentReport(ATTACHMENT, 'file-1')],
  }));
  // A lagging or failing history read must not be able to touch this result.
  provider.history = new Error('history is unavailable');
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider }, targets: [targetRecord()] });
  const result = await service.sendAttachments(BOT_ID, TARGET_ID, {
    text: '', attachments: [ATTACHMENT], requestId: 'draft-1',
  });
  assert.equal(result.sent, true);
  assert.equal(result.receipt.outcome, 'sent');
  assert.equal(result.receipt.requestId, 'draft-1');
  assert.equal(result.receipt.text, null);
  assert.equal(result.receipt.attachments.length, 1);
  assert.deepEqual(result.receipt.attachments[0], providerAttachmentReport(ATTACHMENT, 'file-1'));
  assert.equal(provider.histories.length, 0, 'a confirmed receipt needs no second CDP read');
});

test('sendAttachments fills in a missing provider confirmation from history only', async (t) => {
  const provider = new FakeMessagingProvider();
  const report = providerAttachmentReport(ATTACHMENT, 'file-4');
  delete report.verifiedInHistory;
  provider.sendBehaviors.push(sentAttachmentReceipt({
    messages: ['file-4'],
    attachments: [report],
  }));
  provider.history = {
    messages: [{ messageId: 'file-4', providerMessageId: 'file-4', conversationId: TARGET_ID }],
    bEnd: true,
  };
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider }, targets: [targetRecord()] });
  const result = await service.sendAttachments(BOT_ID, TARGET_ID, {
    attachments: [ATTACHMENT], requestId: 'draft-4',
  });
  assert.equal(result.receipt.outcome, 'sent');
  assert.equal(result.receipt.attachments[0].verifiedInHistory, true);
  assert.equal(provider.histories.length, 1);
});

test('sendAttachments keeps a provider-confirmed outcome when history misses the file', async (t) => {
  const provider = new FakeMessagingProvider();
  provider.sendBehaviors.push(sentAttachmentReceipt({
    messages: ['file-3'],
    attachments: [providerAttachmentReport(ATTACHMENT, 'file-3')],
  }));
  provider.history = { messages: [], bEnd: true };
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider }, targets: [targetRecord()] });
  const result = await service.sendAttachments(BOT_ID, TARGET_ID, {
    attachments: [ATTACHMENT], requestId: 'draft-3',
  });
  assert.equal(result.sent, true, 'a confirmed send must not be downgraded to unknown');
  assert.equal(result.receipt.outcome, 'sent');
  assert.equal(result.receipt.attachments[0].verifiedInHistory, true);
  assert.equal(provider.histories.length, 0);
});

test('sendAttachments reports ecpan-send-unconfirmed when nobody confirms the file', async (t) => {
  const provider = new FakeMessagingProvider();
  const report = providerAttachmentReport(ATTACHMENT, 'file-7');
  report.verifiedInHistory = false;
  provider.sendBehaviors.push(sentAttachmentReceipt({
    messages: ['file-7'],
    attachments: [report],
  }));
  provider.history = new Error('history is unavailable');
  const warnings = [];
  const { service } = await mount(t, {
    providers: { [BOT_SATORI]: provider },
    targets: [targetRecord()],
    logger: { warn: (message) => warnings.push(String(message)) },
  });
  await assert.rejects(
    service.sendAttachments(BOT_ID, TARGET_ID, { attachments: [ATTACHMENT], requestId: 'draft-7' }),
    (error) => error.code === 'ecpan-send-unconfirmed'
      && error.partial === true
      && error.receipt.attachments[0].verifiedInHistory === false,
  );
  const stored = await service.getReceipt('draft-7');
  assert.equal(stored.outcome, 'unknown');
  assert.ok(warnings.some((line) => line.includes('attachment history verification failed')));
});

test('sendAttachments keeps the text receipt when the message also carries text', async (t) => {
  const provider = new FakeMessagingProvider();
  provider.sendBehaviors.push(sentAttachmentReceipt({
    text: { messageId: 'text-1', providerMessageIds: ['text-1'] },
    messages: ['text-1', 'file-2'],
    attachments: [providerAttachmentReport(ATTACHMENT, 'file-2')],
  }));
  provider.history = {
    messages: [
      { messageId: 'text-1', conversationId: TARGET_ID },
      { messageId: 'file-2', conversationId: TARGET_ID },
    ],
    bEnd: true,
  };
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider }, targets: [targetRecord()] });
  const result = await service.sendAttachments(BOT_ID, TARGET_ID, {
    text: '本周报表', attachments: [ATTACHMENT], requestId: 'draft-2',
  });
  assert.equal(result.receipt.outcome, 'sent');
  assert.deepEqual(result.receipt.text, { messageId: 'text-1', providerMessageIds: ['text-1'] });
  assert.deepEqual(result.receipt.providerMessageIds, ['text-1', 'file-2']);
});

test('sendAttachments distinguishes a partial publication from an unconfirmed one', async (t) => {
  const provider = new FakeMessagingProvider();
  provider.sendBehaviors.push(Object.assign(new Error('file rejected after the text chunk'), {
    code: 'ecpan-send-unconfirmed',
    published: 'unknown',
    uncertain: true,
    partial: true,
    receipt: {
      outcome: 'partial',
      startedAt: AT,
      completedAt: '2026-01-01T00:00:02.000Z',
      messageId: 'text-9',
      providerMessageIds: ['text-9'],
      text: { messageId: 'text-9', providerMessageIds: ['text-9'] },
      attachments: [],
    },
  }));
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider }, targets: [targetRecord()] });
  await assert.rejects(
    service.sendAttachments(BOT_ID, TARGET_ID, {
      text: '本周报表', attachments: [ATTACHMENT], requestId: 'draft-4',
    }),
    (error) => error.code === 'ecpan-send-unconfirmed'
      && error.partial === true
      && error.receipt.providerMessageIds.length === 1,
  );
  const stored = await service.getReceipt('draft-4');
  assert.equal(stored.outcome, 'partial', 'the provider fourth value is preserved');
  assert.equal(stored.attachments[0].verifiedInHistory, false);
});

test('sendAttachments refuses a provider report whose digest does not match the staged bytes', async (t) => {
  const provider = new FakeMessagingProvider();
  provider.sendBehaviors.push(sentAttachmentReceipt({
    messages: ['file-5'],
    attachments: [{
      ...providerAttachmentReport(ATTACHMENT, 'file-5'),
      size: 1,
      sha256: 'f'.repeat(64),
    }],
  }));
  provider.history = { messages: [{ messageId: 'file-5', conversationId: TARGET_ID }], bEnd: true };
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider }, targets: [targetRecord()] });
  await assert.rejects(
    service.sendAttachments(BOT_ID, TARGET_ID, { attachments: [ATTACHMENT], requestId: 'draft-5' }),
    (error) => error.code === 'ecpan-send-unconfirmed' && error.partial === true,
  );
});

test('sendAttachments rejects unreadable attachment content before dispatch', async (t) => {
  const provider = new FakeMessagingProvider();
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider }, targets: [targetRecord()] });
  await assert.rejects(
    service.sendAttachments(BOT_ID, TARGET_ID, {
      attachments: [{ ...ATTACHMENT, contentBase64: 'not-base64' }], requestId: 'draft-6',
    }),
    (error) => error.code === 'bad-request',
  );
  assert.equal(provider.sends.length, 0);
});

test('sends to one chat are serialized in call order', async (t) => {
  const provider = new FakeMessagingProvider();
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider }, targets: [targetRecord()] });
  const first = service.sendText(BOT_ID, TARGET_ID, '第一条', { idempotencyKey: `${KEY}-a` });
  const second = service.sendText(BOT_ID, TARGET_ID, '第二条', { idempotencyKey: `${KEY}-b` });
  await Promise.all([first, second]);
  assert.deepEqual(provider.order, ['send:第一条', 'send:第二条']);
});

test('resolveTarget reports the single exact directory match', async (t) => {
  const provider = new FakeMessagingProvider({
    contacts: {
      contacts: [contact('1001', '张三'), contact('1009', '张三丰')], complete: true, hasMore: false,
    },
  });
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider } });
  const resolved = await service.resolveTarget({ name: '张三' });
  assert.equal(resolved.status, 'unique');
  assert.equal(resolved.botId, BOT_ID);
  assert.equal(resolved.target.targetId, TARGET_ID);
  assert.equal(resolved.target.kind, 'user');
  assert.deepEqual(resolved.target.route, { chatId: TARGET_ID });
  assert.deepEqual(provider.contactSearches[0], { query: '张三', scope: 'users' });
});

test('resolveTarget refuses to prove uniqueness from a truncated directory page', async (t) => {
  const provider = new FakeMessagingProvider({
    contacts: { contacts: [contact('1001', '张三')], complete: false, hasMore: true },
  });
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider } });
  const resolved = await service.resolveTarget({ name: '张三' });
  assert.equal(resolved.status, 'unmatched');
  assert.equal(resolved.target, undefined);
  // A truncated page cannot even enumerate its own hits, so it offers no candidates.
  assert.deepEqual(resolved.candidates, []);
  assert.match(resolved.message, /truncated/u);
});

test('resolveTarget is ambiguous when two bots expose the same contact id', async (t) => {
  const one = new FakeMessagingProvider({
    contacts: { contacts: [contact('1001', '张三')], complete: true, hasMore: false },
  });
  const two = new FakeMessagingProvider({
    contacts: { contacts: [contact('1001', '张三')], complete: true, hasMore: false },
  });
  const { service } = await mount(t, {
    bots: [ecpanBot(BOT_ID, BOT_SATORI), ecpanBot(OTHER_BOT_ID, OTHER_SATORI)],
    providers: { [BOT_SATORI]: one, [OTHER_SATORI]: two },
  });
  const resolved = await service.resolveTarget({ name: '张三' });
  assert.equal(resolved.status, 'ambiguous');
  assert.equal(resolved.target, undefined);
  assert.equal(resolved.candidates.length, 1);
});

test('resolveTarget keeps fuzzy name hits unmatched but accepts an exact user id', async (t) => {
  const provider = new FakeMessagingProvider({
    contacts: { contacts: [contact('1009', '张三丰')], complete: true, hasMore: false },
  });
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider } });
  const unmatched = await service.resolveTarget({ name: '张三' });
  assert.equal(unmatched.status, 'unmatched');
  assert.deepEqual(unmatched.candidates, []);
  const byId = await service.resolveTarget({ personId: '1009' });
  assert.equal(byId.status, 'unique');
  assert.equal(byId.target.targetId, 'u1009');
});

test('resolveTarget reports unavailable when no ecpan provider is connected', async (t) => {
  const { service } = await mount(t);
  const resolved = await service.resolveTarget({ name: '张三' });
  assert.equal(resolved.status, 'unavailable');
  assert.equal(resolved.target, undefined);
});

test('resolveTarget requires a name or a person id', async (t) => {
  const { service } = await mount(t, { providers: { [BOT_SATORI]: new FakeMessagingProvider() } });
  await assert.rejects(service.resolveTarget({}), (error) => error.code === 'bad-request');
});

test('getReceipt replays without sending and returns null for an unknown operation', async (t) => {
  const provider = new FakeMessagingProvider();
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider }, targets: [targetRecord()] });
  const sent = await service.sendText(BOT_ID, TARGET_ID, '你好', { idempotencyKey: KEY });
  assert.deepEqual(await service.getReceipt(KEY), sent.receipt);
  assert.deepEqual(await service.getReceipt(sent.receipt.receiptId), sent.receipt);
  assert.equal(await service.getReceipt('direct:unknown'), null);
  assert.equal(provider.sends.length, 1);
});

test('a crash between dispatch and settlement leaves an unknown outcome, never a resend', async (t) => {
  const provider = new FakeMessagingProvider();
  const storageDomain = createFakeStorageDomain();
  const store = await openEcpanMessagingStore(storageDomain);
  let writes = 0;
  const flaky = {
    listTargets: (...args) => store.listTargets(...args),
    readTarget: (...args) => store.readTarget(...args),
    writeTarget: (...args) => store.writeTarget(...args),
    readReceipt: (...args) => store.readReceipt(...args),
    readReceiptByReceiptId: (...args) => store.readReceiptByReceiptId(...args),
    deleteReceipt: (...args) => store.deleteReceipt(...args),
    writeReceipt: (...args) => {
      writes += 1;
      if (writes > 1) throw new Error('storage unavailable');
      return store.writeReceipt(...args);
    },
    close: () => store.close(),
  };
  const { service } = await mount(t, {
    providers: { [BOT_SATORI]: provider },
    targets: [targetRecord()],
    storageDomain,
    store: flaky,
  });
  await assert.rejects(service.sendText(BOT_ID, TARGET_ID, '你好', { idempotencyKey: KEY }), /storage unavailable/u);
  assert.equal(provider.sends.length, 1);
  await assert.rejects(
    service.sendText(BOT_ID, TARGET_ID, '你好', { idempotencyKey: KEY }),
    (error) => error.code === 'send-result-unknown' && error.partial === false,
  );
  assert.equal(provider.sends.length, 1, 'an unsettled operation must never be resent');
  const receipt = await service.getReceipt(KEY);
  assert.equal(receipt.pending, true);
});

test('listRecentMessages reads only a chat recorded as a target', async (t) => {
  const provider = new FakeMessagingProvider();
  provider.history = { messages: [], bEnd: true };
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider }, targets: [targetRecord()] });
  await assert.rejects(
    service.listRecentMessages(BOT_ID, OTHER_TARGET_ID, { count: 5 }),
    (error) => error.code === 'unknown-target',
  );
  assert.equal(provider.histories.length, 0);
});

test('listRecentMessages projects the provider history for attribution', async (t) => {
  const provider = new FakeMessagingProvider();
  provider.history = {
    messages: [
      {
        messageId: 'm-1', providerSeqId: 's-1', conversationId: TARGET_ID, kind: 'direct',
        senderId: 'u1001', senderName: '张三', senderIsBot: false, content: '收到', sentAt: 1_700_000_000_000,
      },
      {
        messageId: 'm-2', conversationId: TARGET_ID, kind: 'direct',
        senderId: 'self', senderIsBot: true, content: '已发送', sentAt: 1_700_000_000_500,
      },
      { messageId: 'm-3', conversationId: OTHER_TARGET_ID, content: '别的会话', sentAt: 1_700_000_000_600 },
      { messageId: 'm-4', conversationId: TARGET_ID, content: '   ', sentAt: 1_700_000_000_700 },
      { messageId: 'm-5', conversationId: TARGET_ID, content: '进度提示', progressNotice: true },
    ],
    bEnd: true,
  };
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider }, targets: [targetRecord()] });
  const { messages } = await service.listRecentMessages(BOT_ID, TARGET_ID, { count: 10 });
  assert.equal(messages.length, 2);
  assert.deepEqual(messages[0], {
    messageId: 'm-1',
    chatId: TARGET_ID,
    chatType: 'direct',
    senderId: 'u1001',
    senderName: '张三',
    text: '收到',
    at: 1_700_000_000_000,
    direction: 'in',
  });
  assert.equal(messages[1].direction, 'out');
  assert.equal(provider.histories[0].limit, 10);
});

test('searchContacts caps the suggestion list and keeps completeness in the detailed call', async (t) => {
  const contacts = Array.from({ length: 25 }, (unused, index) => (
    contact(`10${String(index).padStart(2, '0')}`, `用户${index}`)
  ));
  const provider = new FakeMessagingProvider({ contacts: { contacts, complete: true, hasMore: false } });
  const { service } = await mount(t, { providers: { [BOT_SATORI]: provider } });
  const suggestions = await service.searchContacts(BOT_ID, '用户');
  assert.equal(suggestions.length, 20);
  assert.deepEqual(Object.keys(suggestions[0]).sort(), ['deptName', 'label', 'name', 'userId']);
  const detailed = await service.searchContactsDetailed(BOT_ID, '用户');
  assert.equal(detailed.contacts.length, 25);
  assert.equal(detailed.complete, true);
  assert.equal(detailed.hasMore, false);
});

test('the ledger and receipts survive a service restart over the same domain', async (t) => {
  const storageDomain = createFakeStorageDomain();
  const provider = new FakeMessagingProvider();
  const first = await mount(t, {
    providers: { [BOT_SATORI]: provider }, targets: [targetRecord()], storageDomain,
  });
  const sent = await first.service.sendText(BOT_ID, TARGET_ID, '你好', { idempotencyKey: KEY });
  await first.store.close();

  const registry = createEcpanProviderRegistry();
  registry.register(BOT_SATORI, () => provider);
  const store = await openEcpanMessagingStore(storageDomain);
  const restarted = createEcpanMessaging({
    registry,
    imConnector: createConnector([ecpanBot(BOT_ID, BOT_SATORI)]),
    storageDomain,
    store,
    logger: { warn() {} },
    now: () => Date.parse(AT),
  });
  t.after(async () => {
    await restarted.close();
    await store.close();
  });
  assert.equal((await restarted.listTargets(BOT_ID)).length, 1);
  assert.deepEqual(await restarted.getReceipt(KEY), sent.receipt);
  const replay = await restarted.sendText(BOT_ID, TARGET_ID, '你好', { idempotencyKey: KEY });
  assert.deepEqual(replay.receipt, sent.receipt);
  assert.equal(provider.sends.length, 1);
});

test('the adapter publishes its connected provider and withdraws it on disconnect', async (t) => {
  const registry = createEcpanProviderRegistry();
  const { bot, provider } = await mountFakeProvider(t, { registry });
  assert.equal(registry.has(bot.id), true, 'a connected adapter must be addressable');
  assert.equal(registry.get(bot.id), provider);
  await bot.disconnect();
  assert.equal(registry.has(bot.id), false, 'a disconnected adapter must not be addressable');
  assert.equal(registry.get(bot.id), null);
});

test('a disconnecting adapter never withdraws its successor publication', async (t) => {
  const registry = createEcpanProviderRegistry();
  const { bot, provider } = await mountFakeProvider(t, { registry });
  const successor = { sendMessage: async () => ({}) };
  registry.register(bot.id, () => successor);
  await bot.disconnect();
  assert.equal(registry.get(bot.id), successor,
    'an in-flight teardown must not delete a newer instance that re-published the same key');
  assert.equal(registry.get(bot.id) === provider, false);
});

test('registry withdrawals are identity-checked', async (t) => {
  const registry = createEcpanProviderRegistry();
  const first = registry.register('ecpan:app', () => ({ id: 'first' }));
  registry.register('ecpan:app', () => ({ id: 'second' }));
  assert.equal(registry.unregister('ecpan:app', first), false, 'an old handle must not remove a newer entry');
  assert.equal(registry.get('ecpan:app').id, 'second');
  first();
  assert.equal(registry.get('ecpan:app').id, 'second');
});

test('the storage unit declares both tables at version 1', async () => {
  assert.equal(ECPAN_MESSAGING_DOMAIN.name, 'ecpan_messaging');
  assert.equal(ECPAN_MESSAGING_DOMAIN.version, 1);
  assert.equal(ECPAN_MESSAGING_DOMAIN.layout, 'per-record');
  assert.deepEqual(Object.keys(ECPAN_MESSAGING_DOMAIN.tables).sort(), ['receipts', 'targets']);
  assert.throws(() => ECPAN_MESSAGING_DOMAIN.tables.targets.valueSchema.parse({
    version: 1,
    botId: BOT_ID,
    targetId: TARGET_ID,
    kind: 'group',
    name: '张三',
    route: { chatId: TARGET_ID },
    createdAt: AT,
    updatedAt: AT,
  }));
});

test('close() releases a unit the service opened itself', async (t) => {
  const storageDomain = createFakeStorageDomain();
  const service = createEcpanMessaging({
    registry: createEcpanProviderRegistry(),
    imConnector: createConnector([ecpanBot(BOT_ID, BOT_SATORI)]),
    storageDomain,
    logger: { warn() {} },
  });
  t.after(() => service.close());
  await service.listTargets(BOT_ID);
  assert.equal(storageDomain.opens.length, 1);
  await service.close();
  assert.equal(storageDomain.opens[0].closed, true);
  await assert.rejects(
    service.listTargets(BOT_ID),
    (error) => error.code === 'ecpan-messaging-unavailable',
  );
});

test('the plugin publishes ctx.ecpanMessaging and withdraws it on dispose', async (t) => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const storageDomain = createFakeStorageDomain();
  ctx.provide('im', {
    outputs: { register: () => () => {} },
    sessions: {},
  });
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
  const service = ctx.get('ecpanMessaging');
  assert.ok(service, 'the plugin must publish ctx.ecpanMessaging');
  assert.equal(service.contractVersion, 1);
  assert.equal(service.receiptVersion, 1);
  assert.deepEqual(await service.listBots(), []);
  assert.equal(storageDomain.domains.has('ecpan_messaging'), true, 'the unit is opened while loading');
  await fiber.dispose();
  assert.equal(ctx.get('ecpanMessaging'), undefined, 'disposing the plugin must withdraw the service');
});
