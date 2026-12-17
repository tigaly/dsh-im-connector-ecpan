import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { EcpanConnectPanel } from '../../src/client/panel.mjs';
import { translator } from '../../src/client/locales.mjs';

const h = React.createElement;

function completedStream(frames, failure) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const frame of frames) yield frame;
      if (failure) throw failure;
    },
    dispose() {},
  };
}

function pendingStream({ rejectOnDispose = true, endOnDispose = false } = {}) {
  const state = { disposeCalls: 0, rejectNext: null, resolveNext: null };
  state.handle = {
    [Symbol.asyncIterator]() { return this; },
    next() {
      return new Promise((resolve, reject) => {
        state.resolveNext = resolve;
        state.rejectNext = reject;
      });
    },
    dispose() {
      state.disposeCalls += 1;
      if (endOnDispose) state.resolveNext?.({ done: true });
      else if (rejectOnDispose) state.rejectNext?.(new Error('disposed'));
      return Promise.resolve();
    },
  };
  return state;
}

async function renderPanel(options = {}) {
  let renderer;
  await act(async () => {
    renderer = TestRenderer.create(h(EcpanConnectPanel, {
      t: translator(options.locale ?? 'zh'),
      remote: options.remote ?? { provision: () => completedStream([]) },
      openBots: options.openBots ?? (() => {}),
    }));
  });
  return renderer;
}

async function change(renderer, testId, value) {
  await act(async () => {
    renderer.root.findByProps({ 'data-testid': testId }).props.onChange({ target: { value } });
  });
}

async function submit(renderer) {
  let submission;
  await act(async () => {
    submission = renderer.root.findByType('form').props.onSubmit({ preventDefault() {} });
    await submission;
  });
}

function text(renderer) {
  return JSON.stringify(renderer.toJSON());
}

test('React panel submits disabled scoped provisioning and opens official Bots after success', async () => {
  const calls = [];
  const opened = [];
  const bot = { id: 'bot-secret-safe', appId: 'local-private-app', enabled: false };
  const remote = { provision(request, signal) {
    calls.push({ request, signal });
    return completedStream([{ kind: 'notice', message: 'checking' }, { kind: 'created', bot }]);
  } };
  const renderer = await renderPanel({ remote, openBots: () => opened.push('im-bots') });
  await change(renderer, 'label-input', '  本机助手  ');
  await change(renderer, 'chats-input', 'u123, g456\nu123');
  await submit(renderer);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].request, {
    platform: 'ecpan', label: '本机助手', enabled: false,
    access: { chats: ['u123', 'g456'], users: [], writable: true }, admitOwner: false,
  });
  assert.equal('dispatch' in calls[0].request.access, false);
  assert.ok(calls[0].signal instanceof AbortSignal);
  assert.match(text(renderer), /已创建为停用，请在 Bots 页配置 Agent 并启用/);
  assert.doesNotMatch(text(renderer), /local-private-app|bot-secret-safe/);
  await act(async () => { renderer.root.findByProps({ 'data-testid': 'open-bots' }).props.onClick(); });
  assert.deepEqual(opened, ['im-bots']);
  await act(async () => { renderer.unmount(); });
});

test('React panel rejects invalid or empty chat IDs before calling provision', async () => {
  let calls = 0;
  const renderer = await renderPanel({ remote: { provision() { calls += 1; return completedStream([]); } } });
  await change(renderer, 'label-input', '助手');
  await change(renderer, 'chats-input', 'u123,,g456');
  await submit(renderer);
  assert.equal(calls, 0);
  assert.match(text(renderer), /空项/);
  await change(renderer, 'chats-input', 'x123');
  await submit(renderer);
  assert.equal(calls, 0);
  assert.match(text(renderer), /x123/);
  await act(async () => { renderer.unmount(); });
});

test('React panel explains an appId conflict and opens the existing Bots page', async () => {
  const opened = [];
  const conflict = Object.assign(new Error('duplicate local app'), { code: 'imConnector/conflict' });
  const renderer = await renderPanel({
    remote: { provision: () => completedStream([], conflict) },
    openBots: () => opened.push('im-bots'),
  });
  await change(renderer, 'label-input', '助手');
  await change(renderer, 'chats-input', 'u123');
  await submit(renderer);
  assert.match(text(renderer), /此本机云空间应用已有机器人/);
  assert.match(text(renderer), /没有创建或启用另一个机器人/);
  assert.match(text(renderer), /已存在机器人，请在 Bots 页管理/);
  assert.doesNotMatch(text(renderer), /尚未创建；新机器人始终保持停用/);
  await act(async () => { renderer.root.findByProps({ 'data-testid': 'open-bots' }).props.onClick(); });
  assert.deepEqual(opened, ['im-bots']);
  await act(async () => { renderer.unmount(); });
});

test('React panel shows a localized failure without reflecting sensitive Host error text', async () => {
  const failure = Object.assign(new Error('UID=private Cookie=private secret=private'), {
    code: 'imConnector/provision-failed',
  });
  const renderer = await renderPanel({ locale: 'en', remote: { provision: () => completedStream([], failure) } });
  await change(renderer, 'label-input', 'Assistant');
  await change(renderer, 'chats-input', 'g456');
  await submit(renderer);
  assert.match(text(renderer), /Local provisioning did not finish/);
  assert.doesNotMatch(text(renderer), /UID=private|Cookie=private|secret=private/);
  await act(async () => { renderer.unmount(); });
});

test('React panel cancellation aborts and disposes without reporting a failure', async () => {
  const pending = pendingStream({ rejectOnDispose: false });
  let signal;
  const renderer = await renderPanel({ remote: { provision(request, abortSignal) {
    signal = abortSignal;
    return pending.handle;
  } } });
  await change(renderer, 'label-input', '助手');
  await change(renderer, 'chats-input', 'u123');
  let submission;
  await act(async () => {
    submission = renderer.root.findByType('form').props.onSubmit({ preventDefault() {} });
    await Promise.resolve();
  });
  await act(async () => {
    renderer.root.findByProps({ 'data-testid': 'cancel-provision' }).props.onClick();
    await Promise.resolve();
  });
  assert.equal(signal.aborted, true);
  assert.equal(pending.disposeCalls, 1);
  assert.match(text(renderer), /正在取消，等待连接器最终结果/);
  assert.doesNotMatch(text(renderer), /已请求取消；请在 Bots 页确认结果/);
  await act(async () => {
    pending.rejectNext(new Error('disposed'));
    await submission;
  });
  assert.match(text(renderer), /已请求取消；请在 Bots 页确认结果，任何已创建 bot 均保持停用/);
  assert.doesNotMatch(text(renderer), /确认未创建|未启用任何机器人/);
  assert.equal(renderer.root.findAllByProps({ 'data-testid': 'provision-error' }).length, 0);
  await act(async () => { renderer.unmount(); });
});

test('React panel shows neutral cancellation when dispose ends the iterator normally', async () => {
  const pending = pendingStream({ rejectOnDispose: false, endOnDispose: true });
  const renderer = await renderPanel({ remote: { provision: () => pending.handle } });
  await change(renderer, 'label-input', '助手');
  await change(renderer, 'chats-input', 'u123');
  let submission;
  await act(async () => {
    submission = renderer.root.findByType('form').props.onSubmit({ preventDefault() {} });
    await Promise.resolve();
  });
  await act(async () => {
    renderer.root.findByProps({ 'data-testid': 'cancel-provision' }).props.onClick();
    await submission;
  });
  assert.equal(pending.disposeCalls, 1);
  assert.match(text(renderer), /已请求取消；请在 Bots 页确认结果，任何已创建 bot 均保持停用/);
  assert.doesNotMatch(text(renderer), /已创建为停用|确认未创建|未启用任何机器人/);
  assert.equal(renderer.root.findAllByProps({ 'data-testid': 'provision-success' }).length, 0);
  await act(async () => { renderer.unmount(); });
});

test('React panel reports a disabled bot created after cancellation and opens Bots', async () => {
  const pending = pendingStream({ rejectOnDispose: false });
  const opened = [];
  const bot = { id: 'late-bot-private', enabled: false };
  const renderer = await renderPanel({
    remote: { provision: () => pending.handle },
    openBots: () => opened.push('im-bots'),
  });
  await change(renderer, 'label-input', '助手');
  await change(renderer, 'chats-input', 'u123');
  let submission;
  await act(async () => {
    submission = renderer.root.findByType('form').props.onSubmit({ preventDefault() {} });
    await Promise.resolve();
  });
  await act(async () => {
    renderer.root.findByProps({ 'data-testid': 'cancel-provision' }).props.onClick();
    await Promise.resolve();
  });
  assert.match(text(renderer), /正在取消，等待连接器最终结果/);
  assert.doesNotMatch(text(renderer), /已请求取消；请在 Bots 页确认结果/);
  await act(async () => {
    pending.resolveNext({ done: false, value: { kind: 'created', bot } });
    await submission;
  });
  assert.match(text(renderer), /已创建为停用，请在 Bots 页配置 Agent 并启用/);
  assert.doesNotMatch(text(renderer), /已请求取消；请在 Bots 页确认结果|确认未创建|尚未创建；新机器人始终保持停用/);
  assert.doesNotMatch(text(renderer), /late-bot-private/);
  await act(async () => { renderer.root.findByProps({ 'data-testid': 'open-bots' }).props.onClick(); });
  assert.deepEqual(opened, ['im-bots']);
  await act(async () => { renderer.unmount(); });
});

test('React panel unmount aborts and disposes an active provision run', async () => {
  const pending = pendingStream();
  let signal;
  const renderer = await renderPanel({ remote: { provision(request, abortSignal) {
    signal = abortSignal;
    return pending.handle;
  } } });
  await change(renderer, 'label-input', '助手');
  await change(renderer, 'chats-input', 'g456');
  let submission;
  await act(async () => {
    submission = renderer.root.findByType('form').props.onSubmit({ preventDefault() {} });
    await Promise.resolve();
  });
  await act(async () => {
    renderer.unmount();
    await submission;
  });
  assert.equal(signal.aborted, true);
  assert.equal(pending.disposeCalls, 1);
});

test('React panel renders an intermediate notice while provisioning remains active', async () => {
  const pending = pendingStream();
  let emitNotice;
  pending.handle.next = () => new Promise((resolve, reject) => {
    emitNotice = resolve;
    pending.rejectNext = reject;
  });
  const renderer = await renderPanel({ remote: { provision: () => pending.handle } });
  await change(renderer, 'label-input', '助手');
  await change(renderer, 'chats-input', 'u123');
  let submission;
  await act(async () => {
    submission = renderer.root.findByType('form').props.onSubmit({ preventDefault() {} });
    await Promise.resolve();
  });
  await act(async () => {
    emitNotice({ done: false, value: { kind: 'notice', message: '正在检查本机客户端' } });
    await Promise.resolve();
  });
  assert.match(text(renderer), /正在检查本机客户端/);
  await act(async () => {
    renderer.root.findByProps({ 'data-testid': 'cancel-provision' }).props.onClick();
    pending.rejectNext?.(new Error('disposed'));
    await submission;
  });
  await act(async () => { renderer.unmount(); });
});
