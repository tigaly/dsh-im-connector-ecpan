import test from 'node:test';
import assert from 'node:assert/strict';
import { ImConnectorError } from '@deepseek-ai/dsh-im-connector';
import { registerEcpanPolicyAdmission } from '../../src/official/index.mjs';
import {
  BASE_DISPATCH,
  createEnabledEcpanBot,
  createFakeGate,
  createGateHarness,
  createRecordingLogger,
} from './helpers/gate-harness.mjs';

function user(id) {
  return { id, canExecuteCommands: false };
}

function rec(chatKey, { users = [], mode = 'allowlist' } = {}) {
  return {
    chatKey, mode, users: users.map(user),
    freeResponse: false, steerRequiresCommand: false, privateOnlyCommands: false,
  };
}

test('default mode is legacy and the official access.chats rule behaves as before', async (t) => {
  const h = await createGateHarness(t);
  assert.equal(h.connector.ecpanPolicyMode, 'legacy');
  assert.equal(h.connector.ecpanPolicyGate, undefined);

  const b = await createEnabledEcpanBot(h.connector, { chats: ['u9999'], dispatch: { ...BASE_DISPATCH } });
  assert.equal(h.connector.ecpanPolicyMode, 'legacy');
  assert.deepEqual(h.ecpanIds(b.id), [`im-connector:${b.id}`]);
  assert.deepEqual(h.sources.get(`im-connector:${b.id}`), {
    id: `im-connector:${b.id}`,
    bot: 'ecpan:app-one',
    chats: ['u9999'],
    users: [],
    writable: true,
    dispatch: { ...BASE_DISPATCH },
  });

  // In legacy mode an access update is still validated and re-applied.
  await h.connector.update(b.id, {
    access: { chats: ['u7777', 'g8888'], users: [], writable: true, dispatch: { ...BASE_DISPATCH } },
  });
  assert.deepEqual(h.sources.get(`im-connector:${b.id}`).chats, ['u7777', 'g8888']);

  const last = h.gateLogs().filter(line => line.bot === b.id).at(-1);
  assert.equal(last.mode, 'legacy');
  assert.equal(last.revision, null);
  assert.deepEqual(last.sources, [{
    id: `im-connector:${b.id}`, chat: '*', users: -1,
    output: 'ecpan-final-text', writable: true, store: 'all',
  }]);
});

test('holdEcpanAdmissionPending withdraws every ecpan source immediately and leaves other platforms alone', async (t) => {
  const h = await createGateHarness(t, { other: true });
  const ecpanBot = await createEnabledEcpanBot(h.connector);
  const otherBot = await h.connector.create({
    platform: 'other',
    label: 'other bot',
    appId: 'other-1',
    secret: 'other-secret',
    owner: 'other-owner',
    access: { chats: ['u1'], users: [], writable: true },
  });
  assert.equal(h.sources.has(`im-connector:${ecpanBot.id}`), true);
  assert.equal(h.sources.has(`im-connector:${otherBot.id}`), true);

  h.connector.holdEcpanAdmissionPending();
  assert.equal(h.connector.ecpanPolicyMode, 'pending');
  assert.deepEqual(h.ecpanIds(ecpanBot.id), []);
  assert.equal(h.sources.has(`im-connector:${otherBot.id}`), true, 'non-ecpan admission must not be touched');
  assert.equal(h.connector.entries.get(ecpanBot.id).withdraw, undefined);

  // Holding again stays pending and keeps zero ecpan sources.
  h.connector.holdEcpanAdmissionPending();
  assert.equal(h.connector.ecpanPolicyMode, 'pending');
  assert.deepEqual(h.ecpanIds(ecpanBot.id), []);
  assert.equal(h.sources.has(`im-connector:${otherBot.id}`), true);
  assert.deepEqual(h.violations, []);
});

test('installEcpanPolicyGate replaces the official rule with per-chat policy sources and reconciles on change', async (t) => {
  const h = await createGateHarness(t);
  const b = await createEnabledEcpanBot(h.connector, {
    chats: ['u9999'], dispatch: { ...BASE_DISPATCH, output: 'none' },
  });
  assert.deepEqual(h.ecpanIds(b.id), [`im-connector:${b.id}`]);

  const gate = createFakeGate([
    rec('ecpan:app-one|u1001', { users: ['1001'] }),
    rec('ecpan:app-one|g2002', { users: ['1002', '1003'] }),
    rec('ecpan:app-one|g3003', { mode: 'open', users: ['1004'] }),
  ]);
  h.connector.installEcpanPolicyGate(gate);
  assert.equal(h.connector.ecpanPolicyMode, 'policy');
  assert.equal(h.connector.ecpanPolicyGate.version, 1);
  assert.equal(h.connector.ecpanPolicyGate.onChange.length >= 0, true);
  assert.equal(h.sources.has(`im-connector:${b.id}`), false, 'the official rule must be withdrawn');
  assert.deepEqual(h.ecpanIds(b.id), [
    `im-connector:${b.id}|policy|g2002`,
    `im-connector:${b.id}|policy|g3003`,
    `im-connector:${b.id}|policy|u1001`,
  ]);
  assert.deepEqual(h.sources.get(`im-connector:${b.id}|policy|u1001`), {
    id: `im-connector:${b.id}|policy|u1001`,
    bot: 'ecpan:app-one',
    chats: ['u1001'],
    users: ['1001'],
    writable: true,
    store: 'all',
    dispatch: { ...BASE_DISPATCH, output: 'none' },
  });
  assert.deepEqual(h.sources.get(`im-connector:${b.id}|policy|g2002`).users, ['1002', '1003']);
  assert.deepEqual(h.sources.get(`im-connector:${b.id}|policy|g3003`).users, []);

  // Official admission oracle over the actually registered sources.
  const oracle = (chatId, senderId) => [...h.sources.values()].find(source => (source.bot === '*' || source.bot === 'ecpan:app-one')
    && (source.chats.length === 0 || source.chats.includes(chatId))
    && (source.users.length === 0 || source.users.includes(senderId)));
  assert.ok(oracle('u1001', '1001'));
  assert.equal(oracle('u1001', '2002'), undefined);
  assert.equal(oracle('u9999', '1001'), undefined, 'official access.chat is not admitted in policy mode');
  assert.ok(oracle('g2002', '1002'));
  assert.ok(oracle('g2002', '1003'));
  assert.equal(oracle('g2002', '1009'), undefined);
  assert.ok(oracle('g3003', 'anyone'));
  assert.equal(oracle('g9999', 'anyone'), undefined);

  const installLine = h.gateLogs().filter(line => line.bot === b.id && line.mode === 'policy' && line.revision === 0).at(-1);
  assert.deepEqual(installLine.sources, [
    { id: `im-connector:${b.id}|policy|g2002`, chat: 'g2002', users: 2, output: 'none', writable: true, store: 'all' },
    { id: `im-connector:${b.id}|policy|g3003`, chat: 'g3003', users: -1, output: 'none', writable: true, store: 'all' },
    { id: `im-connector:${b.id}|policy|u1001`, chat: 'u1001', users: 1, output: 'none', writable: true, store: 'all' },
  ]);
  assert.equal(JSON.stringify(installLine).includes(BASE_DISPATCH.prompt), false, 'logs must not contain the prompt');
  assert.equal(JSON.stringify(installLine).includes('1002'), false, 'logs must not contain user ids');

  // Hot reconcile driven by the gate notification: synchronous, full, no restart.
  const before = gate.snapshotCalls;
  gate.setRecords([
    rec('ecpan:app-one|u1001', { users: ['1001', '1005'] }),
    rec('ecpan:app-one|u4004', { users: ['4004'] }),
    rec('ecpan:app-one|g2002', { users: [] }),
  ]);
  assert.equal(gate.snapshotCalls, before + 1);
  assert.deepEqual(h.ecpanIds(b.id), [
    `im-connector:${b.id}|policy|u1001`,
    `im-connector:${b.id}|policy|u4004`,
  ]);
  assert.deepEqual(h.sources.get(`im-connector:${b.id}|policy|u1001`).users, ['1001', '1005']);
  assert.equal(h.sources.has(`im-connector:${b.id}|policy|g2002`), false, 'allowlist group emptied -> no source');
  assert.equal(h.sources.has(`im-connector:${b.id}|policy|g3003`), false, 'removed record -> source withdrawn');
  assert.equal(h.sources.has(`im-connector:${b.id}`), false, 'official rule never returns in policy mode');
  const rev1 = h.gateLogs().filter(line => line.bot === b.id && line.revision === 1).at(-1);
  assert.deepEqual(rev1.sources, [
    { id: `im-connector:${b.id}|policy|u1001`, chat: 'u1001', users: 2, output: 'none', writable: true, store: 'all' },
    { id: `im-connector:${b.id}|policy|u4004`, chat: 'u4004', users: 1, output: 'none', writable: true, store: 'all' },
  ]);

  // Empty records: zero ecpan sources, mode remains policy, no-op combined withdraw handle.
  gate.setRecords([]);
  assert.deepEqual(h.ecpanIds(b.id), []);
  assert.equal(typeof h.connector.entries.get(b.id).withdraw, 'function');
  assert.equal(h.sources.has(`im-connector:${b.id}`), false);
  const last = h.gateLogs().filter(line => line.bot === b.id).at(-1);
  assert.deepEqual(last, { bot: b.id, mode: 'policy', revision: 2, sources: [] });
  assert.deepEqual(h.violations, []);
});

test('a throwing or invalid snapshot denies every ecpan chat without falling back to the official rule', async (t) => {
  const h = await createGateHarness(t);
  const b = await createEnabledEcpanBot(h.connector);
  const gate = createFakeGate([rec('ecpan:app-one|u1001', { users: ['1001'] })]);
  h.connector.installEcpanPolicyGate(gate);
  assert.equal(h.ecpanIds(b.id).length, 1);

  gate.failSnapshot = true;
  assert.doesNotThrow(() => gate.setRecords([rec('ecpan:app-one|u1001', { users: ['1001'] })]));
  assert.equal(h.connector.ecpanPolicyMode, 'policy');
  assert.deepEqual(h.ecpanIds(b.id), []);
  assert.ok(h.logLines('warn').some(message => message.args[0].includes('admissionSnapshot failed')));
  assert.equal(h.sources.has(`im-connector:${b.id}`), false);

  gate.failSnapshot = false;
  for (const invalid of [
    { version: 2, revision: 9, records: [rec('ecpan:app-one|u1001', { users: ['1001'] })] },
    { version: 1, revision: 10, records: 'not-an-array' },
    { version: 1, revision: 11 },
    null,
    undefined,
  ]) {
    gate.setRawSnapshot(invalid);
    assert.doesNotThrow(() => gate.notify());
    assert.equal(h.connector.ecpanPolicyMode, 'policy');
    assert.deepEqual(h.ecpanIds(b.id), [], JSON.stringify(invalid) ?? 'undefined');
    assert.equal(h.sources.has(`im-connector:${b.id}`), false);
  }
  assert.ok(h.logLines('warn').some(message => message.args[0].includes('invalid admission snapshot')));
  const invalidLine = h.gateLogs().find(line => line.bot === b.id && line.mode === 'policy' && line.revision === null);
  assert.ok(invalidLine, 'invalid snapshots are logged with revision null');
  assert.deepEqual(invalidLine.sources, []);

  // A later valid snapshot restores the policy rule; the official rule stays absent.
  gate.setRecords([rec('ecpan:app-one|u1001', { users: ['1001'] })]);
  assert.deepEqual(h.ecpanIds(b.id), [`im-connector:${b.id}|policy|u1001`]);
  assert.equal(h.sources.has(`im-connector:${b.id}`), false);
  assert.deepEqual(h.violations, []);
});

test('clearEcpanPolicyGate picks the fallback; enableEcpanLegacyFallback is a no-op while policy is active', async (t) => {
  const h = await createGateHarness(t);
  const b = await createEnabledEcpanBot(h.connector, { chats: ['u9999'] });
  const gate = createFakeGate([rec('ecpan:app-one|u1001', { users: ['1001'] })]);
  h.connector.installEcpanPolicyGate(gate);
  assert.equal(gate.listenerCount, 1);

  h.connector.enableEcpanLegacyFallback();
  assert.equal(h.connector.ecpanPolicyMode, 'policy');
  assert.deepEqual(h.ecpanIds(b.id), [`im-connector:${b.id}|policy|u1001`]);
  assert.equal(h.sources.has(`im-connector:${b.id}`), false);

  h.connector.clearEcpanPolicyGate('legacy');
  assert.equal(h.connector.ecpanPolicyMode, 'legacy');
  assert.equal(h.connector.ecpanPolicyGate, undefined);
  assert.equal(gate.listenerCount, 0);
  assert.deepEqual(h.ecpanIds(b.id), [`im-connector:${b.id}`]);
  assert.deepEqual(h.sources.get(`im-connector:${b.id}`).chats, ['u9999']);

  // A notification from the discarded gate must not refresh or reinstall anything.
  const before = gate.snapshotCalls;
  gate.setRecords([]);
  assert.equal(gate.snapshotCalls, before);
  assert.equal(h.connector.ecpanPolicyMode, 'legacy');
  assert.deepEqual(h.ecpanIds(b.id), [`im-connector:${b.id}`]);

  h.connector.clearEcpanPolicyGate('pending');
  assert.equal(h.connector.ecpanPolicyMode, 'pending');
  assert.deepEqual(h.ecpanIds(b.id), []);
  h.connector.clearEcpanPolicyGate('legacy');
  assert.equal(h.connector.ecpanPolicyMode, 'legacy');
  assert.deepEqual(h.ecpanIds(b.id), [`im-connector:${b.id}`]);

  h.connector.holdEcpanAdmissionPending();
  assert.equal(h.connector.ecpanPolicyMode, 'pending');
  h.connector.enableEcpanLegacyFallback();
  assert.equal(h.connector.ecpanPolicyMode, 'legacy');
  assert.deepEqual(h.ecpanIds(b.id), [`im-connector:${b.id}`]);

  h.connector.clearEcpanPolicyGate('bogus');
  assert.equal(h.connector.ecpanPolicyMode, 'legacy');
  assert.deepEqual(h.violations, []);
});

test('bot enable/disable rebuilds policy sources; access updates stay validated but do not change admission', async (t) => {
  const h = await createGateHarness(t);
  const dispatch = { ...BASE_DISPATCH, output: 'none' };
  const b = await createEnabledEcpanBot(h.connector, { chats: ['u9999'], dispatch });
  const gate = createFakeGate([rec('ecpan:app-one|u1001', { users: ['1001'] })]);
  h.connector.installEcpanPolicyGate(gate);
  const before = structuredClone(h.sources.get(`im-connector:${b.id}|policy|u1001`));

  await h.connector.update(b.id, { enabled: false });
  assert.deepEqual(h.ecpanIds(b.id), []);
  await h.connector.update(b.id, { enabled: true });
  assert.deepEqual(h.ecpanIds(b.id), [`im-connector:${b.id}|policy|u1001`]);

  // access.chats is ignored for admission in policy mode, yet still validated.
  await h.connector.update(b.id, {
    access: { chats: ['u5555', 'g6666'], users: ['attacker'], writable: true, dispatch: { ...dispatch } },
  });
  assert.deepEqual(h.ecpanIds(b.id), [`im-connector:${b.id}|policy|u1001`]);
  assert.equal(h.sources.has(`im-connector:${b.id}|policy|u5555`), false);
  assert.equal(h.sources.has(`im-connector:${b.id}|policy|g6666`), false);
  assert.deepEqual(h.sources.get(`im-connector:${b.id}|policy|u1001`), before);

  await assert.rejects(h.connector.update(b.id, {
    access: { chats: [], users: [], writable: true },
  }), (error) => {
    assert.ok(error instanceof ImConnectorError);
    assert.equal(error.code, 'configuration');
    assert.match(error.message, /access\.chats/);
    return true;
  });
  assert.deepEqual(h.ecpanIds(b.id), [`im-connector:${b.id}|policy|u1001`]);

  // Empty records plus a disable/enable cycle still yields zero sources.
  gate.setRecords([]);
  assert.deepEqual(h.ecpanIds(b.id), []);
  await h.connector.update(b.id, { enabled: false });
  await h.connector.update(b.id, { enabled: true });
  assert.deepEqual(h.ecpanIds(b.id), []);
  assert.deepEqual(h.violations, []);
});

test('installEcpanPolicyGate validates its argument, replaces the previous gate and fails closed on subscribe errors', async (t) => {
  const h = await createGateHarness(t);
  const b = await createEnabledEcpanBot(h.connector);
  for (const bad of [
    undefined, null, {}, [], 'gate',
    { version: 2, snapshot() {}, onChange() {} },
    { version: 1, snapshot() {} },
    { version: 1, onChange() {} },
    { version: 1, snapshot: 'x', onChange() {} },
    { version: 1, snapshot() {}, onChange: 'x' },
  ]) {
    assert.throws(() => h.connector.installEcpanPolicyGate(bad), (error) => {
      assert.ok(error instanceof ImConnectorError);
      assert.equal(error.code, 'configuration');
      assert.equal(error.message, 'Invalid Ecpan policy admission gate.');
      return true;
    });
  }
  assert.equal(h.connector.ecpanPolicyMode, 'legacy', 'a rejected gate must not change the mode');
  assert.deepEqual(h.ecpanIds(b.id), [`im-connector:${b.id}`]);

  const gateA = createFakeGate([rec('ecpan:app-one|u1001', { users: ['1001'] })]);
  const gateB = createFakeGate([rec('ecpan:app-one|g2002', { users: ['2002'] })]);
  h.connector.installEcpanPolicyGate(gateA);
  assert.deepEqual(h.ecpanIds(b.id), [`im-connector:${b.id}|policy|u1001`]);
  assert.equal(gateA.listenerCount, 1);

  // An invalid install while a gate is active must not disturb the active gate.
  assert.throws(() => h.connector.installEcpanPolicyGate({ version: 2 }), ImConnectorError);
  assert.equal(h.connector.ecpanPolicyMode, 'policy');
  assert.deepEqual(h.ecpanIds(b.id), [`im-connector:${b.id}|policy|u1001`]);
  assert.equal(gateA.listenerCount, 1);

  // Repeated install replaces the old gate and unsubscribes it exactly once.
  h.connector.installEcpanPolicyGate(gateB);
  assert.equal(gateA.listenerCount, 0);
  assert.equal(gateA.unsubscribed, 1);
  assert.deepEqual(h.ecpanIds(b.id), [`im-connector:${b.id}|policy|g2002`]);
  const before = gateA.snapshotCalls;
  gateA.setRecords([rec('ecpan:app-one|u9999', { users: ['9999'] })]);
  assert.equal(gateA.snapshotCalls, before, 'the old gate listener is gone');
  assert.deepEqual(h.ecpanIds(b.id), [`im-connector:${b.id}|policy|g2002`]);

  // A gate whose onChange throws leaves admission pending and revokes all ecpan sources.
  const broken = createFakeGate([rec('ecpan:app-one|u1001', { users: ['1001'] })]);
  broken.failOnChange = true;
  assert.throws(() => h.connector.installEcpanPolicyGate(broken), /onChange exploded/);
  assert.equal(h.connector.ecpanPolicyMode, 'pending');
  assert.equal(h.connector.ecpanPolicyGate, undefined);
  assert.deepEqual(h.ecpanIds(b.id), []);
  assert.equal(h.sources.has(`im-connector:${b.id}`), false);

  // A later healthy gate can still be installed.
  const gateC = createFakeGate([rec('ecpan:app-one|u1001', { users: ['1001'] })]);
  h.connector.installEcpanPolicyGate(gateC);
  assert.equal(h.connector.ecpanPolicyMode, 'policy');
  assert.deepEqual(h.ecpanIds(b.id), [`im-connector:${b.id}|policy|u1001`]);
  assert.deepEqual(h.violations, []);
});

test('multiple ecpan bots reconcile independently by satoriId', async (t) => {
  const h = await createGateHarness(t);
  const botA = await createEnabledEcpanBot(h.connector, { appId: 'app-one', chats: ['u9999'] });
  const botB = await createEnabledEcpanBot(h.connector, { appId: 'app-two', chats: ['g8888'] });
  assert.notEqual(botA.satoriId, botB.satoriId);
  const gate = createFakeGate([
    rec('ecpan:app-one|u1001', { users: ['1001'] }),
    rec('ecpan:app-two|g2002', { users: ['2002'] }),
    rec('ecpan:unknown|u3003', { users: ['3003'] }),
  ]);
  h.connector.installEcpanPolicyGate(gate);
  assert.deepEqual(h.ecpanIds(botA.id), [`im-connector:${botA.id}|policy|u1001`]);
  assert.deepEqual(h.ecpanIds(botB.id), [`im-connector:${botB.id}|policy|g2002`]);
  assert.equal(h.sources.get(`im-connector:${botB.id}|policy|g2002`).bot, 'ecpan:app-two');
  assert.equal(h.sources.get(`im-connector:${botA.id}|policy|u1001`).users.includes('2002'), false);

  await h.connector.update(botA.id, { enabled: false });
  assert.deepEqual(h.ecpanIds(botA.id), []);
  assert.deepEqual(h.ecpanIds(botB.id), [`im-connector:${botB.id}|policy|g2002`]);

  gate.setRecords([
    rec('ecpan:app-one|u1001', { users: ['1001', '1005'] }),
    rec('ecpan:app-two|g2002', { users: ['2002'] }),
  ]);
  assert.deepEqual(h.ecpanIds(botA.id), [], 'disabled bot stays without source during reconcile');
  assert.deepEqual(h.ecpanIds(botB.id), [`im-connector:${botB.id}|policy|g2002`]);

  await h.connector.update(botA.id, { enabled: true });
  assert.deepEqual(h.ecpanIds(botA.id), [`im-connector:${botA.id}|policy|u1001`]);
  assert.deepEqual(h.sources.get(`im-connector:${botA.id}|policy|u1001`).users, ['1001', '1005']);
  assert.deepEqual(h.ecpanIds(botB.id), [`im-connector:${botB.id}|policy|g2002`]);

  h.connector.clearEcpanPolicyGate('legacy');
  assert.deepEqual(h.ecpanIds(botA.id), [`im-connector:${botA.id}`]);
  assert.deepEqual(h.ecpanIds(botB.id), [`im-connector:${botB.id}`]);
  assert.deepEqual(h.sources.get(`im-connector:${botA.id}`).chats, ['u9999']);
  assert.deepEqual(h.sources.get(`im-connector:${botB.id}`).chats, ['g8888']);
  assert.deepEqual(h.violations, []);
});

test('the official ecpan rule and a policy rule never coexist during any transition', async (t) => {
  const h = await createGateHarness(t);
  const b = await createEnabledEcpanBot(h.connector);
  const officialId = `im-connector:${b.id}`;
  const gate = createFakeGate([rec('ecpan:app-one|u1001', { users: ['1001'] })]);

  let mark = h.events.length;
  h.connector.holdEcpanAdmissionPending();
  assert.deepEqual(h.events.slice(mark).map(event => `${event.op}:${event.id}`), [`withdraw:${officialId}`]);

  mark = h.events.length;
  h.connector.installEcpanPolicyGate(gate);
  const installEvents = h.events.slice(mark).map(event => `${event.op}:${event.id}`);
  assert.equal(installEvents.includes(`provide:${officialId}`), false);
  assert.deepEqual(installEvents, [`provide:${officialId}|policy|u1001`]);

  mark = h.events.length;
  gate.setRecords([
    rec('ecpan:app-one|u1001', { users: ['1001'] }),
    rec('ecpan:app-one|g2002', { users: ['2002'] }),
    rec('ecpan:app-one|g3003', { mode: 'open' }),
  ]);
  const reconcileEvents = h.events.slice(mark).map(event => `${event.op}:${event.id}`);
  assert.equal(reconcileEvents[0], `withdraw:${officialId}|policy|u1001`, 'old rules are withdrawn before the new ones are provided');

  mark = h.events.length;
  h.connector.clearEcpanPolicyGate('legacy');
  const fallbackEvents = h.events.slice(mark).map(event => `${event.op}:${event.id}`);
  assert.equal(fallbackEvents.at(-1), `provide:${officialId}`);
  for (const id of fallbackEvents.filter(event => event.startsWith('withdraw:')).map(event => event.slice('withdraw:'.length))) {
    assert.notEqual(id, officialId);
  }

  mark = h.events.length;
  h.connector.installEcpanPolicyGate(gate);
  const reinstallEvents = h.events.slice(mark).map(event => `${event.op}:${event.id}`);
  assert.equal(reinstallEvents[0], `withdraw:${officialId}`);
  assert.equal(reinstallEvents.includes(`provide:${officialId}`), false);

  mark = h.events.length;
  h.connector.holdEcpanAdmissionPending();
  assert.deepEqual(h.events.slice(mark), [], 'hold is a no-op while a policy gate is active');
  assert.equal(h.connector.ecpanPolicyMode, 'policy');
  assert.deepEqual(h.ecpanIds(b.id), [
    `${officialId}|policy|g2002`, `${officialId}|policy|g3003`, `${officialId}|policy|u1001`,
  ]);
  mark = h.events.length;
  h.connector.clearEcpanPolicyGate('pending');
  assert.ok(h.events.slice(mark).every(event => event.op === 'withdraw' && event.id.startsWith(`${officialId}|policy|`)));
  assert.deepEqual(h.ecpanIds(b.id), []);
  assert.deepEqual(h.violations, []);
});

test('refreshEcpanAdmission is reentrancy-safe and runs one extra round for a nested request', async (t) => {
  const h = await createGateHarness(t);
  const b = await createEnabledEcpanBot(h.connector);
  let nested = false;
  let snapshotCalls = 0;
  const records = [rec('ecpan:app-one|u1001', { users: ['1001'] })];
  const gate = {
    version: 1,
    snapshot() {
      snapshotCalls += 1;
      if (!nested) {
        nested = true;
        h.connector.refreshEcpanAdmission();
      }
      return { version: 1, revision: 1, records };
    },
    onChange() { return () => {}; },
  };
  h.connector.holdEcpanAdmissionPending();
  h.connector.installEcpanPolicyGate(gate);
  // Round 1 reads the snapshot and its nested request schedules round 2.
  assert.equal(nested, true);
  assert.equal(snapshotCalls, 2);
  assert.equal(h.connector.ecpanPolicyMode, 'policy');
  assert.deepEqual(h.ecpanIds(b.id), [`im-connector:${b.id}|policy|u1001`]);
  assert.deepEqual(h.violations, []);

  // A normal refresh after that is a single round.
  h.connector.refreshEcpanAdmission();
  assert.equal(snapshotCalls, 3);
  assert.deepEqual(h.ecpanIds(b.id), [`im-connector:${b.id}|policy|u1001`]);
});

test('one refused policy source only denies that chat and refresh never throws', async (t) => {
  const h = await createGateHarness(t);
  const b = await createEnabledEcpanBot(h.connector);
  const gate = createFakeGate([
    rec('ecpan:app-one|u1001', { users: ['1001'] }),
    rec('ecpan:app-one|u2002', { users: ['2002'] }),
  ]);
  const sources = h.connector.home.im.sources;
  const realProvide = sources.provide;
  sources.provide = (source) => {
    if (source.id.endsWith('|u1001')) throw new Error('registry refused');
    return realProvide(source);
  };
  try {
    assert.doesNotThrow(() => h.connector.installEcpanPolicyGate(gate));
  } finally {
    sources.provide = realProvide;
  }
  assert.equal(h.ecpanIds(b.id).includes(`im-connector:${b.id}|policy|u1001`), false);
  assert.equal(h.ecpanIds(b.id).includes(`im-connector:${b.id}|policy|u2002`), true);
  assert.ok(h.logLines('warn').some(message => message.args[0].includes('source %s refused')));
  assert.equal(h.sources.has(`im-connector:${b.id}`), false, 'a refused policy rule never falls back to the official rule');
  assert.deepEqual(h.violations, []);
});

// ---------------------------------------------------------------------------
// registerEcpanPolicyAdmission (service discovery / lifecycle)
// ---------------------------------------------------------------------------

function createService(overrides = {}) {
  const listeners = new Set();
  let records = overrides.records ?? [];
  const service = {
    admission: true,
    admissionContractVersion: 1,
    admissionSnapshot() { return { version: 1, revision: 1, records }; },
    onChange(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    setRecords(next) {
      records = next;
      for (const listener of [...listeners]) listener('set');
    },
    listenerCount() { return listeners.size; },
  };
  delete overrides.records;
  Object.assign(service, overrides);
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete service[key];
  }
  return service;
}

/** Fake Cordis ctx for registerEcpanPolicyAdmission around a fake or real connector. */
function createRegisterContext({ connector, initialService, policyInstalled = () => true, logger } = {}) {
  const calls = [];
  const disposers = [];
  let service = initialService;
  let injectCallback;
  let injectCalls = 0;
  const fakeConnector = connector ?? {
    installEcpanPolicyGate(gate) {
      calls.push(['install', gate]);
      if (fakeConnector.installError !== undefined) throw fakeConnector.installError;
      fakeConnector.gate = gate;
    },
    enableEcpanLegacyFallback() { calls.push(['legacy']); },
    clearEcpanPolicyGate(fallback) { calls.push(['clear', fallback]); fakeConnector.gate = undefined; },
  };
  function invoke(callback) {
    const scoped = {
      get(name) { return name === 'ecpanPolicy' ? service : undefined; },
      effect(register) {
        const dispose = register();
        if (typeof dispose === 'function') disposers.push(dispose);
        return dispose;
      },
    };
    callback(scoped);
  }
  const ctx = {
    imConnector: fakeConnector,
    logger,
    get(name) { return name === 'ecpanPolicy' ? service : undefined; },
    inject(deps, callback) {
      assert.deepEqual(deps, ['ecpanPolicy']);
      injectCalls += 1;
      injectCallback = callback;
      if (service !== undefined && service !== null) invoke(callback);
      return Promise.resolve();
    },
  };
  return {
    ctx,
    calls,
    fakeConnector,
    get injectCalls() { return injectCalls; },
    provideService(next) {
      service = next;
      assert.ok(injectCallback, 'inject callback must have been registered');
      invoke(injectCallback);
    },
    withdrawService() {
      service = undefined;
      for (const dispose of disposers.splice(0)) dispose();
    },
  };
}

test('registerEcpanPolicyAdmission warns and returns when the connector lacks the gate surface', () => {
  const logger = createRecordingLogger();
  let injected = 0;
  const ctx = {
    imConnector: {},
    logger, get() { return undefined; },
    inject() { injected += 1; },
  };
  assert.doesNotThrow(() => registerEcpanPolicyAdmission(ctx, { policyInstalled: () => true }));
  assert.equal(injected, 0);
  assert.ok(logger.warnings.some(args => args[0].includes('connector does not support the policy admission gate')));
});

test('registerEcpanPolicyAdmission falls back to legacy only when the policy package is not installed', () => {
  const logger = createRecordingLogger();
  const h = createRegisterContext({ logger, policyInstalled: () => false });
  registerEcpanPolicyAdmission(h.ctx, { policyInstalled: () => false, logger });
  assert.deepEqual(h.calls, [['legacy']]);
  assert.ok(logger.infos.some(args => args[0].includes('ecpan policy package is not installed')));
  assert.equal(h.injectCalls, 1);
});

test('registerEcpanPolicyAdmission keeps pending when the package is installed but the service is absent, then installs on appearance and clears on withdrawal', () => {
  const logger = createRecordingLogger();
  const h = createRegisterContext({ logger, policyInstalled: () => true });
  registerEcpanPolicyAdmission(h.ctx, { policyInstalled: () => true, logger });
  assert.deepEqual(h.calls, [], 'no legacy fallback and no gate while the service is missing');
  assert.equal(h.injectCalls, 1);

  const service = createService({ records: [rec('ecpan:app-one|u1001', { users: ['1001'] })] });
  h.provideService(service);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0][0], 'install');
  const gate = h.fakeConnector.gate;
  assert.equal(gate.version, 1);
  assert.deepEqual(gate.snapshot(), { version: 1, revision: 1, records: [rec('ecpan:app-one|u1001', { users: ['1001'] })] });

  // onChange is delegated to the service and can be unsubscribed.
  let notified = 0;
  const off = gate.onChange(() => { notified += 1; });
  assert.equal(service.listenerCount(), 1);
  service.setRecords([]);
  assert.equal(notified, 1);
  off();
  service.setRecords([]);
  assert.equal(notified, 1);
  assert.equal(service.listenerCount(), 0);

  // Re-evaluating the same service instance does not install twice.
  h.provideService(service);
  assert.equal(h.calls.length, 1);

  // Service withdrawn -> clear('legacy').
  h.withdrawService();
  assert.deepEqual(h.calls.at(-1), ['clear', 'legacy']);

  // The same instance appearing again is evaluated again from a clean state.
  h.provideService(service);
  assert.equal(h.calls.at(-1)[0], 'install');
  h.withdrawService();
  assert.deepEqual(h.calls.at(-1), ['clear', 'legacy']);
});

test('registerEcpanPolicyAdmission treats an existing service as ready immediately', () => {
  const logger = createRecordingLogger();
  const service = createService();
  const h = createRegisterContext({ logger, initialService: service, policyInstalled: () => true });
  registerEcpanPolicyAdmission(h.ctx, { policyInstalled: () => true, logger });
  assert.equal(h.calls.filter(([name]) => name === 'install').length, 1);
  assert.equal(h.fakeConnector.gate.version, 1);
  assert.equal(h.injectCalls, 1);
});

test('registerEcpanPolicyAdmission falls back to legacy for an older service or any missing capability', () => {
  const cases = [
    ['admission', undefined],
    ['admission', false],
    ['admission', 'true'],
    ['admissionContractVersion', undefined],
    ['admissionContractVersion', 2],
    ['admissionSnapshot', undefined],
    ['admissionSnapshot', 'not-a-function'],
    ['onChange', undefined],
    ['onChange', 42],
  ];
  for (const [field, value] of cases) {
    const logger = createRecordingLogger();
    const service = createService();
    if (value === undefined) delete service[field];
    else service[field] = value;
    const h = createRegisterContext({ logger, initialService: service, policyInstalled: () => true });
    registerEcpanPolicyAdmission(h.ctx, { policyInstalled: () => true, logger });
    assert.deepEqual(h.calls, [['legacy']], `${field}=${String(value)}`);
    assert.ok(logger.warnings.some(args => args[0].includes('lacks the admission contract v1')), `${field}=${String(value)}`);
  }
});

test('registerEcpanPolicyAdmission keeps admission fail-closed when installing the gate throws', () => {
  const logger = createRecordingLogger();
  const h = createRegisterContext({ logger, policyInstalled: () => true });
  h.fakeConnector.installError = new Error('gate install exploded');
  registerEcpanPolicyAdmission(h.ctx, { policyInstalled: () => true, logger });
  const service = createService();
  assert.doesNotThrow(() => h.provideService(service));
  assert.deepEqual(h.calls.map(([name]) => name), ['install']);
  assert.equal(h.fakeConnector.gate, undefined);
  assert.ok(logger.warnings.some(args => args[0].includes('policy gate install failed')));
});

test('registerEcpanPolicyAdmission drives the real SafeImConnector end to end', async (t) => {
  const h = await createGateHarness(t);
  const b = await createEnabledEcpanBot(h.connector, { chats: ['u9999'], dispatch: { ...BASE_DISPATCH, output: 'none' } });
  h.connector.holdEcpanAdmissionPending();
  assert.equal(h.connector.ecpanPolicyMode, 'pending');
  assert.deepEqual(h.ecpanIds(b.id), []);

  const logger = createRecordingLogger();
  const register = createRegisterContext({ connector: h.connector, logger, policyInstalled: () => true });
  registerEcpanPolicyAdmission(register.ctx, { policyInstalled: () => true, logger });
  assert.equal(h.connector.ecpanPolicyMode, 'pending', 'missing service keeps admission pending');
  assert.deepEqual(h.ecpanIds(b.id), []);

  const service = createService({
    records: [
      rec('ecpan:app-one|u1001', { users: ['1001'] }),
      rec('ecpan:app-one|g2002', { mode: 'open' }),
      { chatKey: 'ecpan:other|u3003', mode: 'allowlist', users: [user('3003')] },
    ],
  });
  register.provideService(service);
  assert.equal(h.connector.ecpanPolicyMode, 'policy');
  assert.deepEqual(h.ecpanIds(b.id), [
    `im-connector:${b.id}|policy|g2002`,
    `im-connector:${b.id}|policy|u1001`,
  ]);
  assert.equal(h.sources.get(`im-connector:${b.id}|policy|u1001`).dispatch.output, 'none');
  assert.deepEqual(h.sources.get(`im-connector:${b.id}|policy|g2002`).users, []);

  // Hot change through the real service notification path.
  service.setRecords([
    rec('ecpan:app-one|u4004', { users: ['4004'] }),
  ]);
  assert.deepEqual(h.ecpanIds(b.id), [`im-connector:${b.id}|policy|u4004`]);
  assert.equal(h.sources.has(`im-connector:${b.id}|policy|u1001`), false);
  assert.equal(h.sources.has(`im-connector:${b.id}|policy|g2002`), false);

  // Service withdrawn -> runtime legacy fallback (official access.chats returns).
  register.withdrawService();
  assert.equal(h.connector.ecpanPolicyMode, 'legacy');
  assert.deepEqual(h.ecpanIds(b.id), [`im-connector:${b.id}`]);
  assert.deepEqual(h.sources.get(`im-connector:${b.id}`).chats, ['u9999']);

  // Service appearing again reinstalls the gate from its current snapshot.
  service.setRecords([rec('ecpan:app-one|u1001', { users: ['1001'] })]);
  register.provideService(service);
  assert.equal(h.connector.ecpanPolicyMode, 'policy');
  assert.deepEqual(h.ecpanIds(b.id), [`im-connector:${b.id}|policy|u1001`]);
  assert.equal(h.sources.has(`im-connector:${b.id}`), false);
  assert.deepEqual(h.violations, []);
});
