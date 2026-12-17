import test from 'node:test';
import assert from 'node:assert/strict';
import { PROVISION_CANCELLED, PROVISION_ENDED, startProvision } from '../../src/client/provision.mjs';

function stream(frames, failure) {
  return {
    disposeCalls: 0,
    async *[Symbol.asyncIterator]() {
      for (const frame of frames) yield frame;
      if (failure) throw failure;
    },
    dispose() { this.disposeCalls += 1; },
  };
}

test('provision forwards notices, returns the created bot, and passes one abort signal', async () => {
  const notices = [];
  const bot = { id: 'bot-1', enabled: false };
  const handle = stream([{ kind: 'notice', message: 'Checking local client' }, { kind: 'created', bot }]);
  let received;
  const run = startProvision({ provision(request, signal) {
    received = { request, signal };
    return handle;
  } }, { platform: 'ecpan', enabled: false }, { onNotice: notice => notices.push(notice.message) });
  assert.equal(await run.done, bot);
  assert.deepEqual(notices, ['Checking local client']);
  assert.equal(received.request.enabled, false);
  assert.equal(received.signal.aborted, false);
  assert.equal(handle.disposeCalls, 0);
});

test('provision propagates conflict and failure and rejects an empty stream', async () => {
  const conflict = Object.assign(new Error('conflict'), { code: 'imConnector/conflict' });
  await assert.rejects(startProvision({ provision: () => stream([], conflict) }, {}).done, conflict);
  await assert.rejects(startProvision({ provision: () => stream([]) }, {}).done, { code: PROVISION_ENDED });
});

test('cancel aborts and disposes the remote stream with a distinct cancellation result', async () => {
  let signal;
  let rejectNext;
  const handle = {
    disposeCalls: 0,
    [Symbol.asyncIterator]() { return this; },
    next() { return new Promise((resolve, reject) => { rejectNext = reject; }); },
    dispose() {
      this.disposeCalls += 1;
      rejectNext?.(new Error('stream disposed'));
    },
  };
  const run = startProvision({ provision(request, abortSignal) {
    signal = abortSignal;
    return handle;
  } }, {});
  await run.cancel();
  await assert.rejects(run.done, { code: PROVISION_CANCELLED });
  assert.equal(signal.aborted, true);
  assert.equal(handle.disposeCalls, 1);
  await run.cancel();
  assert.equal(handle.disposeCalls, 1);
});

test('a created frame after cancellation resolves with the disabled bot', async () => {
  let signal;
  let resolveNext;
  const bot = { id: 'bot-late', enabled: false };
  const handle = {
    disposeCalls: 0,
    [Symbol.asyncIterator]() { return this; },
    next() { return new Promise(resolve => { resolveNext = resolve; }); },
    dispose() { this.disposeCalls += 1; },
  };
  const run = startProvision({ provision(request, abortSignal) {
    signal = abortSignal;
    return handle;
  } }, { enabled: false });
  await run.cancel();
  assert.equal(signal.aborted, true);
  assert.equal(handle.disposeCalls, 1);
  resolveNext({ done: false, value: { kind: 'created', bot } });
  assert.equal(await run.done, bot);
});

test('a remote conflict after cancellation is not replaced by a cancellation result', async () => {
  let rejectNext;
  const conflict = Object.assign(new Error('existing bot'), { code: 'imConnector/conflict' });
  const handle = {
    [Symbol.asyncIterator]() { return this; },
    next() { return new Promise((resolve, reject) => { rejectNext = reject; }); },
    dispose() {},
  };
  const run = startProvision({ provision: () => handle }, {});
  await run.cancel();
  rejectNext(conflict);
  await assert.rejects(run.done, conflict);
});
