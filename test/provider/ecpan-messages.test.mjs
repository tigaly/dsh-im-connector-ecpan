import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isConfirmedEcpanOutbound,
  normalizeEcpanMessage,
} from '../../src/provider/ecpan-messages.mjs';
import { normalizeEcpanCdpOrigin } from '../../src/provider/cdp-client.mjs';

const raw = {
  chatId: 'u123',
  msgId: 'm1',
  fromUserId: 'other',
  fromUserName: '数智01',
  sendTime: '1794702954917',
  msgState: 1,
  msgType: 1,
  message: { seqId: 's1', type: 1, message: '你好', extdata: '{}', userName: '数智01' },
};

test('normalizeEcpanMessage maps direct text and marks the local account', () => {
  const incoming = normalizeEcpanMessage(raw, { currentUserId: 'me', currentUserName: '我' });
  assert.equal(incoming.messageId, 'm1');
  assert.equal(incoming.senderId, 'other');
  assert.equal(incoming.senderIsBot, false);
  assert.equal(incoming.kind, 'direct');
  assert.equal(incoming.conversationId, 'u123');
  assert.equal(incoming.content, '你好');
  assert.equal(incoming.originalContent, '你好');
  assert.equal(incoming.providerMessageId, 'm1');
  assert.equal(incoming.providerSeqId, 's1');
  assert.equal(incoming.providerMessageType, 1);
  assert.equal(incoming.senderName, '数智01');
  assert.equal(incoming.mentionKind, 'direct');
  assert.equal(incoming.todoCandidate, true);
  assert.equal(incoming.memoEligible, true);
  assert.equal(incoming.quoteStatus, 'none');
  assert.equal(incoming.quoteTargetId, null);
  assert.equal(incoming.quoteSenderUserId, null);
  assert.equal(incoming.addressed, true);
  assert.deepEqual(incoming.replyTarget, { chatId: 'u123' });
  assert.equal(incoming.sentAt, 1794702954917);
  assert.equal(incoming.contextSource().senderName, '数智01');

  const own = normalizeEcpanMessage({ ...raw, fromUserId: 'me' }, { currentUserId: 'me' });
  assert.equal(own.senderIsBot, true);
});

test('normalizeEcpanMessage handles group mention metadata and removes the name prefix', () => {
  const message = normalizeEcpanMessage({
    ...raw,
    chatId: 'g999',
    message: {
      ...raw.message,
      message: '@我 请回答',
      extdata: JSON.stringify({ atList: [{ userId: 'me' }] }),
    },
  }, { currentUserId: 'me', currentUserName: '我' });
  assert.equal(message.kind, 'group');
  assert.equal(message.addressed, true);
  assert.equal(message.requiresMention, true);
  assert.equal(message.content, '请回答');
  assert.equal(message.originalContent, '@我 请回答');
  assert.equal(message.groupId, 'g999');
  assert.equal(message.mentionKind, 'user');
  assert.equal(message.todoCandidate, true);
  assert.equal(message.memoEligible, true);

  const unaddressed = normalizeEcpanMessage({
    ...raw,
    chatId: 'g999',
    message: { ...raw.message, message: '普通群消息', extdata: '{"atList":[]}' },
  }, { currentUserId: 'me', currentUserName: '我' });
  assert.equal(unaddressed.addressed, false);
  assert.equal(unaddressed.mentionKind, 'none');
  assert.equal(unaddressed.todoCandidate, false);
  assert.equal(unaddressed.memoEligible, false);
  assert.equal(unaddressed.quoteStatus, 'none');

  const atAll = normalizeEcpanMessage({
    ...raw,
    chatId: 'g999',
    message: { ...raw.message, message: '全员通知', extdata: '{"atAll":true}' },
  }, { currentUserId: 'me', currentUserName: '我' });
  assert.equal(atAll.mentionKind, 'all');
  assert.equal(atAll.todoCandidate, false);
  assert.equal(atAll.memoEligible, true);

  const nameOnly = normalizeEcpanMessage({
    ...raw,
    chatId: 'g999',
    message: { ...raw.message, message: '@我 看这里', extdata: '{"atList":[]}' },
  }, { currentUserId: 'me', currentUserName: '我' });
  assert.equal(nameOnly.originalContent, '@我 看这里');
  assert.equal(nameOnly.content, '看这里');
  assert.equal(nameOnly.mentionKind, 'name');
  assert.equal(nameOnly.todoCandidate, true);
  assert.equal(nameOnly.memoEligible, true);
});

test('normalizeEcpanMessage uses only provider reply IDs for memo quote evidence', () => {
  const normalize = (extdata, currentUserId = 'me') => normalizeEcpanMessage({
    ...raw,
    chatId: 'g999',
    message: { ...raw.message, message: '回复原文', extdata: JSON.stringify(extdata) },
  }, { currentUserId, currentUserName: '我' });

  const self = normalize({ reply: {
    replyMsgId: 'quoted-self', uid: 'me', name: '伪造显示名', content: '@我 不应据此判定', replyExtra: 'secret',
  } });
  assert.equal(self.quoteStatus, 'self');
  assert.equal(self.quoteTargetId, 'quoted-self');
  assert.equal(self.quoteSenderUserId, 'me');
  assert.equal(self.memoEligible, true);
  assert.equal(self.addressed, false, 'a quote alone must not address the AI bot');
  assert.equal(self.mentionKind, 'none');
  assert.equal(self.todoCandidate, false);
  assert.equal('replyExtra' in self, false);

  const other = normalize({ reply: {
    replyMsgId: 'quoted-other', uid: 'other-user', name: '我', content: '@我 不能覆盖可靠的其他用户 ID',
  } });
  assert.equal(other.quoteStatus, 'other');
  assert.equal(other.quoteTargetId, 'quoted-other');
  assert.equal(other.quoteSenderUserId, 'other-user');
  assert.equal(other.memoEligible, false);

  for (const [extdata, targetId, senderId] of [
    [{ reply: { replyMsgId: 'unknown-sender', name: '我', content: '@我 仍只是未知引用' } }, 'unknown-sender', null],
    [{ reply: { uid: 'other-user' } }, null, 'other-user'],
    [{ reply: {} }, null, null],
  ]) {
    const unknown = normalize(extdata);
    assert.equal(unknown.quoteStatus, 'unknown');
    assert.equal(unknown.quoteTargetId, targetId);
    assert.equal(unknown.quoteSenderUserId, senderId);
    assert.equal(unknown.memoEligible, true, 'uncertain replies remain reviewable');
    assert.equal(unknown.addressed, false);
  }

  const missingIdentity = normalize({ reply: { replyMsgId: 'quoted-self', uid: 'me' } }, null);
  assert.equal(missingIdentity.quoteStatus, 'unknown');
  assert.equal(missingIdentity.memoEligible, true);

  const directOther = normalizeEcpanMessage({
    ...raw,
    message: { ...raw.message, extdata: JSON.stringify({ reply: { replyMsgId: 'direct-other', uid: 'other-user' } }) },
  }, { currentUserId: 'me', currentUserName: '我' });
  assert.equal(directOther.kind, 'direct');
  assert.equal(directOther.quoteStatus, 'other');
  assert.equal(directOther.memoEligible, true, 'direct messages remain eligible regardless of quote target');

  const forged = normalize({ quotedMessageId: 'me', quotedSenderUserId: 'me' });
  assert.equal(forged.quoteStatus, 'none', 'unrelated lookalike keys are not quote evidence');
  assert.equal(forged.memoEligible, false);
});

test('normalizeEcpanMessage rejects records without stable routing identity', () => {
  assert.equal(normalizeEcpanMessage({ ...raw, msgId: undefined, message: { ...raw.message, seqId: undefined } }), null);
  assert.equal(normalizeEcpanMessage({ ...raw, fromUserId: '', senderId: '' }), null);
  assert.equal(normalizeEcpanMessage({ ...raw, chatId: '' }), null);
});

test('isConfirmedEcpanOutbound accepts only a real successful provider message', () => {
  const confirmed = isConfirmedEcpanOutbound(raw, {
    chatId: 'u123', senderId: 'other', text: '你好', seqId: 's1', notBefore: 1794702954917,
  });
  assert.equal(confirmed, true);
  for (const candidate of [
    { ...raw, msgState: -1 },
    { ...raw, msgId: '0' },
    { ...raw, msgId: '-1' },
    { ...raw, fromUserId: 'somebody-else' },
    { ...raw, chatId: 'u999' },
  ]) {
    assert.equal(isConfirmedEcpanOutbound(candidate, {
      chatId: 'u123', senderId: 'other', text: '你好', seqId: 's1', notBefore: 1794702954917,
    }), false);
  }
  assert.equal(isConfirmedEcpanOutbound({ ...raw, message: { ...raw.message, seqId: 'rewritten' } }, {
    chatId: 'u123', senderId: 'other', text: '你好', seqId: 'client-seq', notBefore: 1794702954917,
  }), false);
  assert.equal(isConfirmedEcpanOutbound(raw, {
    chatId: 'u123', senderId: 'other', text: '你好', notBefore: 1794702954917,
  }), true);
  assert.equal(isConfirmedEcpanOutbound(raw, {
    chatId: 'u123', senderId: 'other', text: '你好', notBefore: 1794702954917, allowTimeFallback: false,
  }), false);
});

test('CDP origin validation is restricted to explicit loopback origins', () => {
  assert.equal(normalizeEcpanCdpOrigin(), 'http://127.0.0.1:9222');
  assert.equal(normalizeEcpanCdpOrigin('http://127.0.0.1:9222/'), 'http://127.0.0.1:9222');
  for (const value of [
    'http://localhost:9222',
    'https://127.0.0.1:9222',
    'http://0.0.0.0:9222',
    'http://127.0.0.1:9222/json/list',
    'http://127.0.0.1',
  ]) {
    assert.throws(() => normalizeEcpanCdpOrigin(value), TypeError);
  }
});
