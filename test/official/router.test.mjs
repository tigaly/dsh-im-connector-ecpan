import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import * as officialPlugin from '../../src/official/index.mjs';
import { ECPAN_FINAL_TEXT_OUTPUT } from '../../src/official/output.mjs';
import { detectPolicyPackage } from '../../src/official/policy-admission.mjs';
import {
  createEcpanConversationRouter,
  ECPAN_COMPOSITION_RESET_REASON,
  ECPAN_CONVERSATION_OWNER,
  ecpanConversationKey,
} from '../../src/official/router.mjs';

const BASE_DISPATCH = Object.freeze({
  agentPreset: 'im-agent',
  cwd: 'D:\\workspace',
  provider: 'lingji',
  model: 'model-a',
});

/** The exact host surface used by the router, including cross-generation dedupe. */
class MemorySessionHost {
  records = new Map();
  deliveries = [];
  resets = [];

  async ensure(spec) {
    const known = this.records.get(spec.key);
    if (known && known.owner !== spec.owner) throw new Error('ownership');
    const record = {
      ...spec,
      sessionId: known?.sessionId ?? `${spec.key}#0`,
      generation: known?.generation ?? 0,
      createdAt: known?.createdAt ?? 1,
      lastActiveAt: known?.lastActiveAt ?? 1,
    };
    this.records.set(spec.key, record);
    return record;
  }

  get(keyOrId) {
    return this.records.get(keyOrId)
      ?? [...this.records.values()].find(record => record.sessionId === keyOrId);
  }

  deliveredTo(key, deliveryId) {
    return this.deliveries.find(delivery => delivery.key === key && delivery.id === deliveryId)?.sessionId;
  }

  async deliver(target, delivery) {
    const record = this.get(target);
    assert.ok(record, 'delivery targets a hosted session');
    if (this.deliveries.some(item => item.sessionId === record.sessionId && item.id === delivery.id)) return;
    this.deliveries.push({ ...delivery, key: record.key, sessionId: record.sessionId });
  }

  async reset(key, reason, options = {}) {
    const known = this.records.get(key);
    if (!known) return undefined;
    if (options.expectedGeneration !== undefined && known.generation !== options.expectedGeneration) return undefined;
    this.resets.push({ key, reason, options, replaced: known.sessionId });
    const next = {
      ...known,
      generation: known.generation + 1,
      sessionId: `${key}#${known.generation + 1}`,
      createdAt: known.createdAt + 1,
    };
    this.records.set(key, next);
    return known.sessionId;
  }
}

function harness(rawDispatch = { ...BASE_DISPATCH }, writable = true) {
  const sessions = new MemorySessionHost();
  const bot = {
    id: 'bot-1', platform: 'ecpan', satoriId: 'ecpan:app',
    access: { dispatch: rawDispatch, writable },
  };
  const ctx = {
    im: { sessions },
    imConnector: { list: () => [bot] },
  };
  return {
    ctx, sessions, bot,
    route: createEcpanConversationRouter(ctx),
    get rawDispatch() { return bot.access.dispatch; },
    setDispatch(dispatch) { bot.access = { ...bot.access, dispatch }; },
  };
}

function eventFor(h, {
  messageId = 'message-1', chatId = 'u123', type = 'direct', addressed = true,
  self = false, platform = 'ecpan', dispatch = h.rawDispatch, writable = h.bot.access.writable,
  noDispatch = false, sourceId = 'im-connector:bot-1',
} = {}) {
  const message = {
    key: `ecpan:app|${messageId}`,
    chat: { key: `ecpan:app|${chatId}`, ref: { id: chatId, type } },
    sender: { self },
    addressed,
  };
  // SourceConfig fills these values even when the raw connector input omitted them.
  const resolved = noDispatch || dispatch === undefined ? undefined : {
    output: 'none', delivery: 'steer', prompt: '', ...dispatch,
  };
  const event = {
    message,
    source: {
      id: sourceId, bot: 'ecpan:app', writable, store: 'all', dispatch: resolved,
    },
    bot: { id: 'ecpan:app', platform },
    deliverCalls: [],
    async deliver(target, options) {
      event.deliverCalls.push({ target, options });
      await h.sessions.deliver(target, {
        ...options,
        id: options.id ?? message.key,
        content: options.content ?? [message],
      });
    },
  };
  return event;
}

const ignored = async () => ({ kind: 'ignored', reason: 'next' });

test('direct and group chats own stable independent sessions and same-chat messages reuse one', async () => {
  const h = harness();
  const direct1 = eventFor(h, { messageId: 'direct-1', chatId: 'u123' });
  const group = eventFor(h, { messageId: 'group-1', chatId: 'g123', type: 'group' });
  const direct2 = eventFor(h, { messageId: 'direct-2', chatId: 'u123' });

  const first = await h.route(direct1, ignored);
  const grouped = await h.route(group, ignored);
  const reused = await h.route(direct2, ignored);

  const directKey = ecpanConversationKey('ecpan:app|u123');
  const groupKey = ecpanConversationKey('ecpan:app|g123');
  assert.deepEqual([...h.sessions.records.keys()].sort(), [directKey, groupKey].sort());
  assert.notEqual(first.sessions[0], grouped.sessions[0]);
  assert.equal(reused.sessions[0], first.sessions[0]);
  assert.equal(h.sessions.records.get(directKey).generation, 0);
  assert.equal(h.sessions.records.get(groupKey).generation, 0);
  assert.ok([...h.sessions.records.keys()].every(key => !key.startsWith('im:dispatcher:')));
  for (const [key, chat] of [[directKey, 'ecpan:app|u123'], [groupKey, 'ecpan:app|g123']]) {
    const record = h.sessions.records.get(key);
    assert.equal(record.owner, ECPAN_CONVERSATION_OWNER);
    assert.equal(record.chat, chat);
    assert.equal(record.bindings, undefined);
    assert.equal(record.output, ECPAN_FINAL_TEXT_OUTPUT);
  }
  assert.deepEqual(h.sessions.deliveries.map(delivery => delivery.id), [
    'ecpan:app|direct-1', 'ecpan:app|group-1', 'ecpan:app|direct-2',
  ]);
  assert.deepEqual(direct1.deliverCalls, [{
    target: first.sessions[0],
    options: { mode: 'steer', media: true },
  }]);
  assert.equal('id' in direct1.deliverCalls[0].options, false);
  assert.equal('content' in direct1.deliverCalls[0].options, false);
});

test('a duplicate message returns its prior generation without a second event.deliver', async () => {
  const h = harness();
  const event = eventFor(h);
  const first = await h.route(event, ignored);
  const duplicate = await h.route(event, ignored);
  assert.deepEqual(duplicate, first);
  assert.equal(event.deliverCalls.length, 1);
  assert.equal(h.sessions.deliveries.length, 1);
  assert.equal(h.sessions.records.size, 1);
});

test('composition changes reset only the affected chat with an expected-generation guard', async () => {
  const h = harness();
  await h.route(eventFor(h, { messageId: 'direct-old', chatId: 'u123' }), ignored);
  await h.route(eventFor(h, { messageId: 'group-old', chatId: 'g123', type: 'group' }), ignored);
  const directKey = ecpanConversationKey('ecpan:app|u123');
  const groupKey = ecpanConversationKey('ecpan:app|g123');
  const oldDirect = h.sessions.records.get(directKey).sessionId;
  const oldGroup = h.sessions.records.get(groupKey).sessionId;

  h.setDispatch({ ...BASE_DISPATCH, model: 'model-b', restrict: { deny: ['bash'] } });
  const changed = await h.route(eventFor(h, { messageId: 'direct-new', chatId: 'u123' }), ignored);
  const direct = h.sessions.records.get(directKey);
  assert.equal(direct.generation, 1);
  assert.notEqual(direct.sessionId, oldDirect);
  assert.equal(changed.sessions[0], direct.sessionId);
  assert.deepEqual(direct.composition, {
    ...BASE_DISPATCH, model: 'model-b', restrict: { deny: ['bash'] },
  });
  assert.deepEqual(h.sessions.resets, [{
    key: directKey,
    reason: ECPAN_COMPOSITION_RESET_REASON,
    options: { expectedGeneration: 0 },
    replaced: oldDirect,
  }]);
  assert.equal(h.sessions.records.get(groupKey).sessionId, oldGroup);
  assert.equal(h.sessions.records.get(groupKey).generation, 0);

  await h.route(eventFor(h, { messageId: 'group-new', chatId: 'g123', type: 'group' }), ignored);
  assert.equal(h.sessions.records.get(groupKey).generation, 1);
  assert.notEqual(h.sessions.records.get(groupKey).sessionId, oldGroup);
  assert.equal(h.sessions.resets.length, 2);
});

test('default output is final-text while explicit none and custom renderers survive normalization', async () => {
  const standard = harness();
  await standard.route(eventFor(standard), ignored);
  assert.equal([...standard.sessions.records.values()][0].output, ECPAN_FINAL_TEXT_OUTPUT);

  const disabled = harness({ ...BASE_DISPATCH, output: 'none' });
  await disabled.route(eventFor(disabled), ignored);
  assert.equal([...disabled.sessions.records.values()][0].output, 'none');

  const custom = harness({ ...BASE_DISPATCH, output: 'trace' });
  await custom.route(eventFor(custom), ignored);
  assert.equal([...custom.sessions.records.values()][0].output, 'trace');
});

test('raw dispatch lookup recognizes per-chat policy source ids for the same bot', async () => {
  const policyId = 'im-connector:bot-1|policy|u123';
  const disabled = harness({ ...BASE_DISPATCH, output: 'none' });
  await disabled.route(eventFor(disabled, { sourceId: policyId }), ignored);
  assert.equal([...disabled.sessions.records.values()][0].output, 'none');

  const standard = harness({ ...BASE_DISPATCH });
  await standard.route(eventFor(standard, { sourceId: policyId }), ignored);
  assert.equal([...standard.sessions.records.values()][0].output, ECPAN_FINAL_TEXT_OUTPUT);

  const custom = harness({ ...BASE_DISPATCH, output: 'trace' });
  await custom.route(eventFor(custom, { sourceId: policyId }), ignored);
  assert.equal([...custom.sessions.records.values()][0].output, 'trace');

  // The legacy official id keeps resolving the raw dispatch too.
  const legacy = harness({ ...BASE_DISPATCH, output: 'none' });
  await legacy.route(eventFor(legacy, { sourceId: 'im-connector:bot-1' }), ignored);
  assert.equal([...legacy.sessions.records.values()][0].output, 'none');

  // Another bot's source ids must not resolve this bot's raw dispatch; the
  // resolved source.dispatch is then used as-is.
  const foreign = harness({ ...BASE_DISPATCH });
  await foreign.route(eventFor(foreign, { sourceId: 'im-connector:bot-2|policy|u123' }), ignored);
  assert.equal([...foreign.sessions.records.values()][0].output, 'none');
  const foreignLegacy = harness({ ...BASE_DISPATCH });
  await foreignLegacy.route(eventFor(foreignLegacy, { sourceId: 'im-connector:bot-10' }), ignored);
  assert.equal([...foreignLegacy.sessions.records.values()][0].output, 'none');
});

test('no dispatch, unaddressed, own and non-ecpan messages pass through without opening agents', async () => {
  const h = harness();
  const cases = [
    eventFor(h, { noDispatch: true }),
    eventFor(h, { messageId: 'unaddressed', type: 'group', chatId: 'g123', addressed: false }),
    eventFor(h, { messageId: 'own', self: true }),
    eventFor(h, { messageId: 'other', platform: 'other' }),
  ];
  for (const event of cases) assert.deepEqual(await h.route(event, ignored), { kind: 'ignored', reason: 'next' });
  assert.equal(h.sessions.records.size, 0);
  assert.equal(h.sessions.deliveries.length, 0);
});

test('real Cordis effects keep slash commands first, later plugins behind, and clean up both registrations', async (t) => {
  const h = harness();
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const renderers = new Map();
  let platformWithdrawals = 0;
  ctx.provide('im', {
    sessions: h.sessions,
    outputs: {
      register(renderer) {
        renderers.set(renderer.id, renderer);
        return () => renderers.delete(renderer.id);
      },
      get(id) { return renderers.get(id); },
    },
  });
  ctx.provide('imConnector', {
    list: () => [h.bot],
    registerPlatform() { return () => { platformWithdrawals += 1; }; },
  });
  ctx.provide('http', {});
  h.ctx.im = ctx.im;

  const fiber = await ctx.plugin(officialPlugin);
  assert.equal(renderers.has(ECPAN_FINAL_TEXT_OUTPUT), true);
  const order = [];
  await ctx.plugin({
    name: 'later-plugin',
    apply(scope) {
      scope.on('im/message', async (_event, next) => { order.push('later'); return next(); });
    },
  });
  await ctx.plugin({
    name: 'slash-commands',
    apply(scope) {
      scope.on('im/message', async (_event, next) => { order.push('slash'); return next(); }, { prepend: true });
    },
  });

  const direct = eventFor(h);
  const originalDeliver = direct.deliver;
  direct.deliver = async (...args) => { order.push('conversation'); return originalDeliver(...args); };
  const outcome = await ctx.waterfall('im/message', direct, async () => {
    order.push('fallback');
    return { kind: 'ignored' };
  });
  assert.equal(outcome.kind, 'handled');
  assert.deepEqual(order, ['slash', 'conversation']);

  order.length = 0;
  await ctx.waterfall('im/message', eventFor(h, { addressed: false, type: 'group', chatId: 'g123' }), async () => {
    order.push('fallback');
    return { kind: 'ignored' };
  });
  assert.deepEqual(order, ['slash', 'later', 'fallback']);

  await fiber.dispose();
  assert.equal(renderers.size, 0);
  assert.equal(platformWithdrawals, 1);
  const count = h.sessions.records.size;
  order.length = 0;
  await ctx.waterfall('im/message', eventFor(h, { messageId: 'after-dispose' }), async () => {
    order.push('fallback');
    return { kind: 'ignored' };
  });
  assert.deepEqual(order, ['slash', 'later', 'fallback']);
  assert.equal(h.sessions.records.size, count);
});

test('apply awaits the nested IM fiber before its own startup can settle', async (t) => {
  const order = [];
  let release;
  let settled = false;
  const gate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const scoped = {
    im: {
      outputs: {
        register(renderer) {
          order.push(`output:${renderer.id}`);
          return () => {};
        },
      },
    },
    effect(register) { return register(); },
    on(name) {
      order.push(`listener:${name}`);
      return () => {};
    },
  };
  const ctx = {
    imConnector: {
      registerPlatform() { order.push('platform'); return () => {}; },
      holdEcpanAdmissionPending() { order.push('hold'); },
      installEcpanPolicyGate() { order.push('gate:install'); },
      enableEcpanLegacyFallback() { order.push('legacy'); },
      clearEcpanPolicyGate() { order.push('gate:clear'); },
    },
    effect(register) { return register(); },
    get(name) { return name === 'im' ? {} : undefined; },
    inject(deps, callback) {
      if (deps[0] === 'storageDomain') {
        // The messaging/client half waits for the domain instead of skipping
        // itself; here there is none, so it reports unavailable and returns.
        order.push('inject:storage');
        return Promise.resolve().then(() => callback({ get: () => undefined }));
      }
      if (deps[0] === 'ecpanPolicy') {
        order.push('inject:policy');
        // The lifetime callback only registers its disposer when no policy
        // service is present and never blocks apply.
        callback({
          get: () => undefined,
          effect(register) { return register(); },
        });
        return Promise.resolve();
      }
      assert.deepEqual(deps, ['im']);
      return (async () => {
        order.push('inject:waiting');
        await gate;
        callback(scoped);
        order.push('inject:ready');
      })();
    },
  };

  const starting = Promise.resolve(officialPlugin.apply(ctx)).then(() => {
    settled = true;
    order.push('apply:done');
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled, false, 'apply must not settle while the nested IM fiber is pending');
  assert.deepEqual(order, ['hold', 'platform', 'inject:waiting']);
  release();
  await starting;
  assert.deepEqual(order, [
    'hold', 'platform', 'inject:waiting', `output:${ECPAN_FINAL_TEXT_OUTPUT}`,
    'listener:im/message', 'inject:ready',
    // The dev tree has no policy package; an environment that resolves one
    // stays pending instead of calling enableEcpanLegacyFallback().
    ...(detectPolicyPackage() ? [] : ['legacy']),
    'inject:policy', 'inject:storage', 'apply:done',
  ]);
});
