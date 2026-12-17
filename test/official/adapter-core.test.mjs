import test from 'node:test';
import assert from 'node:assert/strict';
import { h, PartialSendError, Status, toText } from '@deepseek-ai/cordis-plugin-im-core';
import { mountFakeProvider, normalizedMessage } from './helpers/fake-provider.mjs';

const directTarget = { chat: { id: 'u123', type: 'direct', name: 'Alice' } };

test('connect validates provider identity and disconnect is idempotent', async (t) => {
  const { bot, provider } = await mountFakeProvider(t);
  assert.equal(provider.startCalls, 1);
  assert.equal(provider.options.expectedAccountId, 'account-1');
  assert.equal('secret' in provider.options, false);
  assert.equal('appId' in provider.options, false);
  assert.equal(bot.selfId, 'account-1');
  assert.deepEqual(bot.user, { id: 'account-1', name: 'Local Account', isBot: true });
  assert.equal(bot.status, Status.ONLINE);
  assert.equal(bot.modeOrder[0], 'text');
  assert.equal(bot.idempotentSend(), false);
  await bot.stop();
  await bot.disconnect();
  assert.equal(provider.closeCalls, 1);
  assert.equal(bot.status, Status.OFFLINE);
});

test('startup group and own backfill use provisioned selfId before start resolves', async (t) => {
  const sessions = [];
  const groupMessage = normalizedMessage({
    messageId: 'startup-group-1',
    providerMessageId: 'startup-group-1',
    providerSeqId: 'startup-seq-1',
    conversationId: 'g123',
    kind: 'group',
    chatName: 'Startup Group',
    groupId: 'g123',
    groupName: 'Startup Group',
    mentionKind: 'user',
    addressed: true,
    content: '/status',
  });
  const ownMessage = normalizedMessage({
    messageId: 'startup-own-1',
    providerMessageId: 'startup-own-1',
    providerSeqId: 'startup-own-seq-1',
    conversationId: 'g123',
    kind: 'group',
    chatName: 'Startup Group',
    groupId: 'g123',
    groupName: 'Startup Group',
    senderId: 'account-1',
    senderName: 'Local Account',
    senderIsBot: true,
    mentionKind: 'none',
    addressed: false,
    content: 'my earlier message',
  });
  const { bot, provider } = await mountFakeProvider(t, {
    startupMessages: [groupMessage, ownMessage],
    observe(ctx) {
      ctx.on('satori/receive', session => {
        assert.equal(session.bot.selfId, 'account-1');
        sessions.push(session);
      });
    },
  });
  assert.equal(provider.startCalls, 1);
  assert.equal(sessions.length, 2);
  assert.equal(bot.selfId, 'account-1');
  assert.equal(sessions[0].message.mentions.self, true);
  assert.deepEqual(sessions[0].message.mentions.users, [{ id: 'account-1', isBot: true }]);
  assert.equal(sessions[1].message.sender.id, sessions[1].bot.selfId);
  assert.equal(sessions[1].message.sender.isBot, true);
  // This is official ImIntake's own-message guard (intake.ts:160).
  const external = sessions.filter(session => session.message.sender.id !== session.bot.selfId);
  assert.deepEqual(external.map(session => session.message.id), ['startup-group-1']);
});

test('private messages map chat, sender, content, quote and stable intake id', async (t) => {
  const { ctx, provider } = await mountFakeProvider(t);
  const sessions = [];
  ctx.on('satori/receive', session => { sessions.push(session); });
  await provider.emit(normalizedMessage({
    quoteStatus: 'other', quoteTargetId: 'quoted-1', quoteSenderUserId: 'other-sender',
  }));
  assert.equal(sessions.length, 1);
  const [session] = sessions;
  assert.equal(session.type, 'message');
  assert.equal(session.event.id, 'message-1');
  assert.equal(session.message.id, 'message-1');
  assert.deepEqual(session.message.aliases, ['sequence-1']);
  assert.deepEqual(session.message.chat, { id: 'u123', type: 'direct', name: 'Alice' });
  assert.deepEqual(session.message.sender, { id: 'alice-id', name: 'Alice', isBot: false });
  assert.equal(toText(session.message.content), 'hello');
  assert.equal(session.message.time, 1_700_000_000_000);
  assert.deepEqual(session.message.mentions, { self: false, all: false, users: [] });
  assert.deepEqual(session.message.quote, { id: 'quoted-1', sender: { id: 'other-sender' } });
});

test('group direct @, name @, @all and unaddressed messages map mention gates', async (t) => {
  const { ctx, provider } = await mountFakeProvider(t);
  const messages = [];
  ctx.on('satori/receive', session => { messages.push(session.message); });
  const cases = [
    ['user', true, false, 1],
    ['name', true, false, 1],
    ['all', true, true, 0],
    ['none', false, false, 0],
  ];
  for (let index = 0; index < cases.length; index++) {
    const [mentionKind, addressed, all, userCount] = cases[index];
    await provider.emit(normalizedMessage({
      messageId: `group-${index}`,
      providerMessageId: `group-${index}`,
      providerSeqId: `group-seq-${index}`,
      conversationId: 'g123',
      kind: 'group',
      chatName: 'Project Group',
      groupId: 'g123',
      groupName: 'Project Group',
      mentionKind,
      addressed,
      content: mentionKind === 'name' ? '/status' : `@Local Account ${index}`,
    }));
    const message = messages.at(-1);
    assert.equal(message.chat.type, 'group');
    assert.equal(message.mentions.self, addressed);
    assert.equal(message.mentions.all, all);
    assert.equal(message.mentions.users.length, userCount);
    if (userCount) assert.equal(message.mentions.users[0].id, 'account-1');
  }
  assert.equal(messages.length, cases.length);
});

test('stable provider ids cooperate with official intake dedupe on redelivery', async (t) => {
  const { ctx, provider } = await mountFakeProvider(t);
  const seen = new Set();
  let accepted = 0;
  ctx.on('satori/receive', session => {
    const key = `${session.bot.id}|${session.event.id ?? session.message.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    accepted += 1;
  });
  const message = normalizedMessage();
  await provider.emit(message);
  await provider.emit({ ...message });
  assert.equal(accepted, 1);
  assert.deepEqual([...seen], [`${ctx.bots[0].id}|message-1`]);
});

test('intake failure rejects provider delivery so its AI anchor is not advanced', async (t) => {
  const { ctx, provider } = await mountFakeProvider(t);
  let attempts = 0;
  ctx.on('satori/receive', async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('durable store unavailable');
  });
  await assert.rejects(provider.emit(normalizedMessage()), /listeners of event "satori\/receive" failed/);
  await provider.emit(normalizedMessage());
  assert.equal(attempts, 2);
});

test('progress notices are acknowledged without starting an official IM message', async (t) => {
  const { ctx, provider } = await mountFakeProvider(t);
  let received = 0;
  ctx.on('satori/receive', () => { received += 1; });
  await provider.emit(normalizedMessage({ progressNotice: true }));
  assert.equal(received, 0);
});

test('real core pipeline sends text and preserves paragraph and line breaks', async (t) => {
  const { bot, provider } = await mountFakeProvider(t);
  const result = await bot.send(directTarget, [
    h('p', 'first ', h('b', 'bold')),
    h('p', 'second', h('br'), 'line'),
  ], { idempotencyKey: 'operation-1' });
  assert.equal(provider.sendCalls.length, 1);
  assert.deepEqual(provider.sendCalls[0], {
    target: { chatId: 'u123', name: 'Alice' },
    text: 'first bold\n\nsecond\nline',
    requestId: 'operation-1',
  });
  assert.equal(result.handle.mode, 'text');
  assert.equal(result.handle.parts[0].id, 'provider-message-1');
  assert.equal(result.handle.parts[0].kind, 'text');
});

test('quote metadata is lowered to ordinary text instead of failing renderer replies', async (t) => {
  const { bot, provider } = await mountFakeProvider(t);
  const result = await bot.send(directTarget, [
    h('quote', { id: 'old-message' }),
    h('p', 'quoted reply text'),
  ]);
  assert.equal(provider.sendCalls.length, 1);
  assert.equal(provider.sendCalls[0].text, 'quoted reply text');
  assert.equal('quote' in provider.sendCalls[0], false);
  assert.equal(result.handle.parts.length, 1);
});

test('unknown thrown and returned outcomes never retry a non-idempotent send', async (t) => {
  for (const behavior of [
    Object.assign(new Error('CDP closed after dispatch'), {
      code: 'ecpan-send-unconfirmed', uncertain: true,
    }),
    { outcome: 'unknown', error: { code: 'ecpan-send-unconfirmed', message: 'timeout' } },
    { outcome: 'sent', verifiedInHistory: false },
    { outcome: 'sent', messageId: null, providerMessageIds: [] },
  ]) {
    const { bot, provider } = await mountFakeProvider(t);
    provider.queueSend(behavior);
    await assert.rejects(bot.send(directTarget, 'possibly delivered'), error => {
      assert.equal(error.kind, 'retryable');
      assert.equal(error.published, 'unknown');
      return true;
    });
    assert.equal(provider.sendCalls.length, 1);
  }
});

test('provider partial errors become core PartialSendError with confirmed parts and no retry', async (t) => {
  for (const returned of [false, true]) {
    const { bot, provider } = await mountFakeProvider(t);
    const receipt = {
      outcome: 'partial',
      startedAt: '2026-01-01T00:00:00.000Z',
      completedAt: '2026-01-01T00:00:01.000Z',
      messageId: 'image-confirmed',
      providerMessageIds: ['text-1', 'text-2', 'image-confirmed'],
      text: { messageId: 'text-2', providerMessageIds: ['text-1', 'text-2'] },
      attachments: [{
        kind: 'image', fileName: 'pixel.png', mediaType: 'image/png', size: 1,
        messageId: 'image-confirmed', providerMessageIds: ['image-confirmed'], verifiedInHistory: true,
      }],
      error: { code: 'ecpan-send-unconfirmed', message: 'file outcome unknown' },
    };
    const providerError = Object.assign(new Error('file outcome unknown'), {
      code: 'ecpan-send-unconfirmed', published: 'unknown', uncertain: true, partial: true, receipt,
    });
    provider.queueSend(returned ? receipt : providerError);
    await assert.rejects(bot.send(directTarget, 'confirmed prefix'), error => {
      assert.ok(error instanceof PartialSendError);
      assert.strictEqual(error.receipt, receipt);
      assert.strictEqual(error.cause.receipt, receipt);
      assert.equal(error.cause.message, 'file outcome unknown');
      assert.equal(error.handle.bot, bot.id);
      assert.equal(error.handle.mode, 'text');
      assert.deepEqual(error.handle.parts.map(part => part.id), ['text-1', 'text-2', 'image-confirmed']);
      assert.deepEqual(error.handle.parts.map(part => part.kind), ['text', 'text', 'image']);
      assert.strictEqual(error.handle.state.receipt, receipt);
      return true;
    });
    assert.equal(provider.sendCalls.length, 1, `returned=${returned} must not retry`);
  }
});

test('definite pre-send refusal is published=no and is not retried', async (t) => {
  const { bot, provider } = await mountFakeProvider(t);
  provider.queueSend(Object.assign(new Error('session disabled'), {
    code: 'ecpan-session-disabled', published: 'no', uncertain: false,
  }));
  await assert.rejects(bot.send(directTarget, 'must not send'), error => {
    assert.equal(error.kind, 'permission');
    assert.equal(error.published, 'no');
    return true;
  });
  assert.equal(provider.sendCalls.length, 1);
  await assert.rejects(bot.send({ chat: { id: 'invalid', type: 'direct' } }, 'bad target'), error => {
    assert.equal(error.code, 'invalid-target');
    assert.equal(error.published, 'no');
    return true;
  });
  assert.equal(provider.sendCalls.length, 1);
});

test('unsupported media, edit, withdrawal, reactions and streaming fail explicitly before provider work', async (t) => {
  const { bot, provider } = await mountFakeProvider(t);
  for (const element of [
    h('audio', { src: 'data:audio/mpeg;base64,AA==' }),
    h('video', { src: 'data:video/mp4;base64,AA==' }),
  ]) {
    await assert.rejects(bot.send(directTarget, element), error => {
      assert.equal(error.code, 'capability-unavailable');
      assert.equal(error.published, 'no');
      return true;
    });
  }
  assert.equal(provider.sendCalls.length, 0);
  const sent = await bot.send(directTarget, 'ordinary text');
  const capabilities = [
    () => bot.edit(sent.handle, 'replacement'),
    () => bot.delete(sent.handle),
    () => bot.createReaction({ id: 'provider-message-1', chat: directTarget.chat }, '👍'),
    () => bot.deleteReaction({ id: 'provider-message-1', chat: directTarget.chat }, '👍'),
  ];
  for (const operation of capabilities) {
    await assert.rejects(operation(), error => error.code === 'capability-unavailable' && error.published === 'no');
  }
  assert.throws(() => bot.stream(directTarget), error => error.code === 'capability-unavailable');
  assert.equal(provider.sendCalls.length, 1);
});
