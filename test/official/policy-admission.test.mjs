import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chatIdOfPolicyRecord,
  ECPAN_POLICY_ADMISSION_VERSION,
  isConnectorSourceId,
  isPolicySourceId,
  POLICY_CHAT_ID_PATTERN,
  POLICY_SOURCE_SEGMENT,
  policySourceId,
  policySourcesForBot,
} from '../../src/official/policy-admission.mjs';

const BASE_DISPATCH = Object.freeze({
  agentPreset: 'chat',
  provider: 'p',
  model: 'm',
  cwd: 'D:\\x',
  output: 'none',
  delivery: 'steer',
  prompt: 'hello',
});

function user(id, canExecuteCommands = false) {
  return { id, canExecuteCommands };
}

function rec(chatKey, {
  mode = 'allowlist', users = [], freeResponse = false,
  steerRequiresCommand = false, privateOnlyCommands = false,
} = {}) {
  return { chatKey, mode, users, freeResponse, steerRequiresCommand, privateOnlyCommands };
}

function bot(access = {}, overrides = {}) {
  return {
    id: 'bot-abc',
    platform: 'ecpan',
    satoriId: 'ecpan:app',
    enabled: true,
    access: {
      chats: ['u9999'], users: [], writable: true,
      dispatch: { ...BASE_DISPATCH },
      ...access,
    },
    ...overrides,
  };
}

// Oracle copied from the official dsh-im runtime (admitsChat / allows) to
// assert the derived rules through the same semantics the host applies.
function allows(list, value) {
  return list === undefined || list.length === 0 || list.includes(value);
}
function admitsChat(source, botId, chatId) {
  return (source.bot === '*' || source.bot === botId) && allows(source.chats, chatId);
}
function admittedBy(sources, botId, chatId, senderId) {
  return sources.find(source => admitsChat(source, botId, chatId) && allows(source.users, senderId));
}

test('policy source ids match exactly and never cross bot boundaries', () => {
  assert.equal(ECPAN_POLICY_ADMISSION_VERSION, 1);
  assert.equal(POLICY_SOURCE_SEGMENT, '|policy|');
  assert.equal(policySourceId('bot-abc', 'u1001'), 'im-connector:bot-abc|policy|u1001');
  assert.equal(policySourceId('bot-abc', 'g2002'), 'im-connector:bot-abc|policy|g2002');

  assert.equal(isPolicySourceId('bot-1', 'im-connector:bot-1|policy|u123'), true);
  assert.equal(isPolicySourceId('bot-1', 'im-connector:bot-1'), false);
  assert.equal(isPolicySourceId('bot-1', 'im-connector:bot-10|policy|u123'), false);
  assert.equal(isPolicySourceId('bot-1', 'im-connector:bot-1|policy|'), true, 'prefix-only contract');

  assert.equal(isConnectorSourceId('bot-1', 'im-connector:bot-1'), true);
  assert.equal(isConnectorSourceId('bot-1', 'im-connector:bot-1|policy|u123'), true);
  assert.equal(isConnectorSourceId('bot-3', 'im-connector:bot-30|policy|u1'), false);
  assert.equal(isConnectorSourceId('bot-3', 'im-connector:bot-30'), false);
  assert.equal(isConnectorSourceId('bot-3', 'im-connector:bot-3x'), false);
  assert.equal(isConnectorSourceId('bot-1', 'im-connector:bot-2|policy|u123'), false);
  for (const value of [undefined, null, 0, 42, {}, [], '', 'im-connector:']) {
    assert.equal(isConnectorSourceId('bot-1', value), false);
    assert.equal(isPolicySourceId('bot-1', value), false);
  }
});

test('chatIdOfPolicyRecord accepts only two-segment chat keys of this bot with a valid u/g chat id', () => {
  assert.equal(chatIdOfPolicyRecord('ecpan:app|u1001', 'ecpan:app'), 'u1001');
  assert.equal(chatIdOfPolicyRecord('ecpan:app|g2002', 'ecpan:app'), 'g2002');
  assert.equal(chatIdOfPolicyRecord('ecpan:local-0123456789abcdef01234567|u1', 'ecpan:local-0123456789abcdef01234567'), 'u1');
  assert.equal(chatIdOfPolicyRecord('ecpan:app|uA-b_c', 'ecpan:app'), 'uA-b_c');
  for (const bad of [
    'ecpan:app|u1001|extra', 'ecpan:app', 'ecpan:app|', 'ecpan:app|u', 'ecpan:app|g',
    'ecpan:app|U1001', 'ecpan:app|x1001', 'ecpan:app|u 1001', 'ecpan:app|u1001 ', 'ecpan:app|u1001\n',
    'ecpan:app|g/2002', 'ecpan:app|u<script>', `ecpan:app|u${'1'.repeat(128)}`,
  ]) {
    assert.equal(chatIdOfPolicyRecord(bad, 'ecpan:app'), null, bad);
  }
  assert.equal(chatIdOfPolicyRecord('ecpan:other|u1001', 'ecpan:app'), null, 'cross-bot prefix');
  assert.equal(chatIdOfPolicyRecord('ecpan:app|u1001', ''), null);
  assert.equal(chatIdOfPolicyRecord('ecpan:app|u1001', undefined), null);
  assert.equal(chatIdOfPolicyRecord(undefined, 'ecpan:app'), null);
  assert.equal(chatIdOfPolicyRecord(42, 'ecpan:app'), null);
  assert.equal(POLICY_CHAT_ID_PATTERN.test('u1001'), true);
  assert.equal(POLICY_CHAT_ID_PATTERN.test('g2002'), true);
  assert.equal(POLICY_CHAT_ID_PATTERN.test(`u${'1'.repeat(127)}`), true);
});

test('policySourcesForBot returns no source for empty, non-array or malformed input', () => {
  const b = bot();
  assert.deepEqual(policySourcesForBot(b, []), []);
  assert.deepEqual(policySourcesForBot(b, undefined), []);
  assert.deepEqual(policySourcesForBot(b, null), []);
  assert.deepEqual(policySourcesForBot(b, { chatKey: 'ecpan:app|u1001' }), []);
  assert.deepEqual(policySourcesForBot(b, 'nope'), []);
  const malformed = [
    null, undefined, 42, 'x', {}, { chatKey: 42 },
    rec('ecpan:app|u1001|extra', { users: [user('1001')] }),
    rec('ecpan:other|u1001', { users: [user('1001')] }),
    rec('ecpan:app|u', { users: [user('1001')] }),
    rec('ecpan:app|U1001', { users: [user('1001')] }),
    rec('ecpan:app|x1001', { users: [user('1001')] }),
    rec('ecpan:app|u1001', { users: [] }),
    rec('ecpan:app|g2002', { users: [] }),
  ];
  assert.deepEqual(policySourcesForBot(b, malformed), []);
  assert.deepEqual(policySourcesForBot(bot({}, { satoriId: 42 }), [
    rec('ecpan:app|u1001', { users: [user('1001')] }),
  ]), [], 'a non-string satoriId denies everything');
});

test('policySourcesForBot derives direct chat sources from bare user ids with the exact official shape', () => {
  const b = bot();
  const sources = policySourcesForBot(b, [
    rec('ecpan:app|u1001', { users: [user('1001', true), user('1002'), user('1001'), user(''), user(7)] }),
  ]);
  assert.deepEqual(sources, [{
    id: 'im-connector:bot-abc|policy|u1001',
    bot: 'ecpan:app',
    chats: ['u1001'],
    users: ['1001', '1002'],
    writable: true,
    store: 'all',
    dispatch: { ...BASE_DISPATCH },
  }]);
  assert.equal(sources[0].dispatch.output, 'none');
  assert.equal(admittedBy(sources, 'ecpan:app', 'u1001', '1001'), sources[0]);
  assert.equal(admittedBy(sources, 'ecpan:app', 'u1001', '9999'), undefined);
  // canExecuteCommands never changes admission.
  assert.deepEqual(
    policySourcesForBot(b, [rec('ecpan:app|u1001', { users: [user('1001', false)] })]),
    policySourcesForBot(b, [rec('ecpan:app|u1001', { users: [user('1001', true)] })]),
  );
});

test('direct chats never admit an empty user list, even with mode open', () => {
  const b = bot();
  assert.deepEqual(policySourcesForBot(b, [
    rec('ecpan:app|u1001', { mode: 'allowlist', users: [] }),
    rec('ecpan:app|u1002', { mode: 'open', users: [] }),
  ]), []);
  // open on a direct chat with a non-empty list just keeps that list.
  const sources = policySourcesForBot(b, [
    rec('ecpan:app|u1001', { mode: 'open', users: [user('1001')] }),
  ]);
  assert.deepEqual(sources.map(source => ({ chats: source.chats, users: source.users })), [
    { chats: ['u1001'], users: ['1001'] },
  ]);
});

test('group allowlist and group open derive the documented user lists', () => {
  const b = bot();
  // allowlist with members -> all bare ids
  const allow = policySourcesForBot(b, [
    rec('ecpan:app|g2002', { users: [user('1002'), user('1003')] }),
  ]);
  assert.deepEqual(allow.map(source => ({ id: source.id, bot: source.bot, chats: source.chats, users: source.users, store: source.store })), [{
    id: 'im-connector:bot-abc|policy|g2002', bot: 'ecpan:app', chats: ['g2002'],
    users: ['1002', '1003'], store: 'all',
  }]);
  // allowlist with no members -> no source at all
  assert.deepEqual(policySourcesForBot(b, [rec('ecpan:app|g2003', { users: [] })]), []);
  // open -> users [] regardless of listed users; only this group
  const open = policySourcesForBot(b, [
    rec('ecpan:app|g2004', { mode: 'open', users: [user('1004')] }),
    rec('ecpan:app|g2005', { mode: 'open', users: [] }),
  ]);
  assert.deepEqual(open.map(source => ({ id: source.id, chats: source.chats, users: source.users })), [
    { id: 'im-connector:bot-abc|policy|g2004', chats: ['g2004'], users: [] },
    { id: 'im-connector:bot-abc|policy|g2005', chats: ['g2005'], users: [] },
  ]);
  // other policy flags never change the derived admission rule
  for (const key of ['freeResponse', 'steerRequiresCommand', 'privateOnlyCommands']) {
    const withFlag = policySourcesForBot(b, [
      rec('ecpan:app|g2006', { users: [user('1006')], [key]: true }),
      rec('ecpan:app|u1007', { users: [user('1007')], [key]: true }),
    ]);
    const withoutFlag = policySourcesForBot(b, [
      rec('ecpan:app|g2006', { users: [user('1006')] }),
      rec('ecpan:app|u1007', { users: [user('1007')] }),
    ]);
    assert.deepEqual(withFlag, withoutFlag, key);
  }
});

test('prefixed user ids are kept verbatim and therefore never match a bare sender id', () => {
  const b = bot();
  const sources = policySourcesForBot(b, [
    rec('ecpan:app|u1001', { users: [user('u1001')] }),
  ]);
  assert.equal(sources.length, 1);
  assert.deepEqual(sources[0].users, ['u1001']);
  assert.equal(admittedBy(sources, 'ecpan:app', 'u1001', '1001'), undefined, 'bare sender.id must not be normalized to match');
  assert.equal(admittedBy(sources, 'ecpan:app', 'u1001', 'u1001')?.id, sources[0].id);
});

test('dispatch is deep-copied and its omitted output is normalized to ecpan-final-text', () => {
  const raw = {
    agentPreset: 'chat', provider: 'p', model: 'm', cwd: 'D:\\x',
    delivery: 'steer', prompt: 'hello', restrict: { deny: ['bash'], allow: ['read'] },
  };
  const b = bot({ dispatch: raw });
  const records = [
    rec('ecpan:app|u1001', { users: [user('1001')] }),
    rec('ecpan:app|g2002', { users: [user('1002')] }),
  ];
  const sources = policySourcesForBot(b, records);
  assert.equal(sources.length, 2);
  for (const source of sources) {
    assert.equal(source.dispatch.output, 'ecpan-final-text');
    assert.notEqual(source.dispatch, raw, 'dispatch must not share the raw object');
    assert.notEqual(source.dispatch.restrict, raw.restrict, 'nested dispatch fields must not be shared');
    assert.deepEqual(source.dispatch.restrict, raw.restrict);
    assert.equal(source.dispatch.delivery, 'steer');
    assert.equal(source.dispatch.prompt, 'hello');
  }
  assert.notEqual(sources[0].dispatch, sources[1].dispatch, 'each source gets its own copy');
  sources[0].dispatch.restrict.deny.push('mutated');
  sources[0].dispatch.prompt = 'mutated';
  assert.deepEqual(raw.restrict.deny, ['bash']);
  assert.equal(raw.prompt, 'hello');
  assert.equal('output' in raw, false, 'the raw dispatch is never rewritten');

  const omitted = { ...BASE_DISPATCH };
  delete omitted.output;
  for (const [label, dispatch, expected] of [
    ['omitted', omitted, 'ecpan-final-text'],
    ['explicit undefined', { ...BASE_DISPATCH, output: undefined }, 'ecpan-final-text'],
    ['none', { ...BASE_DISPATCH, output: 'none' }, 'none'],
    ['custom', { ...BASE_DISPATCH, output: 'custom' }, 'custom'],
    ['ecpan-final-text', { ...BASE_DISPATCH, output: 'ecpan-final-text' }, 'ecpan-final-text'],
  ]) {
    const [source] = policySourcesForBot(bot({ dispatch }), [rec('ecpan:app|u1001', { users: [user('1001')] })]);
    assert.equal(source.dispatch.output, expected, label);
  }
});

test('dispatch is omitted when absent and writable mirrors access.writable === true', () => {
  const access = { chats: ['u9999'], users: [], writable: false, dispatch: undefined };
  const b = bot(access);
  const [source] = policySourcesForBot(b, [rec('ecpan:app|u1001', { users: [user('1001')] })]);
  assert.equal('dispatch' in source, false);
  assert.equal(source.writable, false);
  assert.equal('dispatch' in policySourcesForBot(bot({ dispatch: undefined }), [rec('ecpan:app|u1001', { users: [user('1001')] })])[0], false);
  assert.equal(policySourcesForBot(bot({ writable: 'yes' }), [rec('ecpan:app|u1001', { users: [user('1001')] })])[0].writable, false);
  assert.equal(policySourcesForBot(bot({ writable: true }), [rec('ecpan:app|u1001', { users: [user('1001')] })])[0].writable, true);
});

test('records are isolated per bot satoriId and duplicate chat keys keep the first record', () => {
  const app = bot();
  const other = bot({}, { id: 'bot-other', satoriId: 'ecpan:other' });
  const records = [
    rec('ecpan:app|u1001', { users: [user('1001')] }),
    rec('ecpan:app|u1001', { users: [user('9999')] }),
    rec('ecpan:app|g2002', { users: [user('1002')] }),
    rec('ecpan:other|u3003', { users: [user('3003')] }),
  ];
  const appSources = policySourcesForBot(app, records);
  const otherSources = policySourcesForBot(other, records);
  assert.deepEqual(appSources.map(source => source.chats[0]), ['u1001', 'g2002']);
  assert.deepEqual(appSources[0].users, ['1001']);
  assert.deepEqual(otherSources.map(source => source.chats[0]), ['u3003']);
  assert.deepEqual(otherSources.map(source => source.id), ['im-connector:bot-other|policy|u3003']);
  assert.ok(appSources.every(source => source.bot === 'ecpan:app'));
  assert.ok(otherSources.every(source => source.bot === 'ecpan:other'));
});

test('official admission oracle: members pass, non-members and other chats/bots fail, group open admits only that group', () => {
  const b = bot();
  const sources = policySourcesForBot(b, [
    rec('ecpan:app|u1001', { users: [user('1001')] }),
    rec('ecpan:app|g2002', { users: [user('1002'), user('1003')] }),
    rec('ecpan:app|g3003', { mode: 'open', users: [user('1004')] }),
  ]);
  // Every source targets exactly one chat and never the wildcard bot.
  for (const source of sources) {
    assert.equal(source.bot, 'ecpan:app');
    assert.equal(source.chats.length, 1);
    assert.ok(source.users.length === 1 || source.users.length === 2 || source.users.length === 0);
  }
  // (2) direct member passes, other sender fails
  assert.equal(admittedBy(sources, 'ecpan:app', 'u1001', '1001')?.id, 'im-connector:bot-abc|policy|u1001');
  assert.equal(admittedBy(sources, 'ecpan:app', 'u1001', '2002'), undefined);
  // (1)(e) the legacy official chat u9999 has no source:
  assert.equal(admittedBy(sources, 'ecpan:app', 'u9999', '1001'), undefined);
  // (5)(6) group allowlist members pass, others fail
  assert.equal(admittedBy(sources, 'ecpan:app', 'g2002', '1002')?.id, 'im-connector:bot-abc|policy|g2002');
  assert.equal(admittedBy(sources, 'ecpan:app', 'g2002', '1003')?.id, 'im-connector:bot-abc|policy|g2002');
  assert.equal(admittedBy(sources, 'ecpan:app', 'g2002', '1009'), undefined);
  // (7) group open admits any member of that group only
  assert.equal(admittedBy(sources, 'ecpan:app', 'g3003', 'anyone')?.id, 'im-connector:bot-abc|policy|g3003');
  assert.equal(admittedBy(sources, 'ecpan:app', 'g3003', '1004')?.id, 'im-connector:bot-abc|policy|g3003');
  assert.equal(admittedBy(sources, 'ecpan:app', 'g2002', '1004'), undefined, 'open on g3003 must not admit g2002');
  assert.equal(admittedBy(sources, 'ecpan:app', 'u3003', 'anyone'), undefined);
  assert.equal(admittedBy(sources, 'ecpan:app', 'g9999', 'anyone'), undefined);
  // another bot never matches these rules
  assert.equal(admittedBy(sources, 'ecpan:other', 'g3003', 'anyone'), undefined);
  assert.equal(admittedBy(sources, 'ecpan:other', 'u1001', '1001'), undefined);
  // no generated source ever carries an empty chats list (that would admit every chat)
  assert.equal(sources.every(source => Array.isArray(source.chats) && source.chats.length > 0), true);
});
