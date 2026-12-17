import test from 'node:test';
import assert from 'node:assert/strict';
import { toText } from '@deepseek-ai/cordis-plugin-im-core';
import {
  createEcpanFinalTextRenderer,
  ECPAN_FINAL_TEXT_OUTPUT,
  finalTextOf,
} from '../../src/official/output.mjs';

function activity(status = 'done', segments = [{ kind: 'text', text: 'final answer' }]) {
  return {
    session: {
      key: 'conversation:ecpan:app|u123',
      sessionId: 'conversation:ecpan:app|u123#0',
      output: ECPAN_FINAL_TEXT_OUTPUT,
      bindings: [{ chat: 'ecpan:app|u123', writable: true, home: true }],
    },
    turn: 1,
    status,
    segments,
    startedAt: 1,
    updatedAt: 2,
  };
}

test('final-text publishes assistant markdown once at done, excluding reasoning and tool previews', async () => {
  const sent = [];
  const renderer = createEcpanFinalTextRenderer();
  const current = activity('running', [
    { kind: 'reasoning', text: 'private reasoning' },
    { kind: 'text', text: 'first **markdown**' },
    { kind: 'tool', callId: 'call-1', name: 'im_send', args: '{}', status: 'running' },
    { kind: 'text', text: 'second line' },
  ]);
  const io = { chat: 'ecpan:app|u123', send: async content => { sent.push(content); return { status: 'confirmed' }; } };
  const turn = renderer.begin(current, io);
  turn.update(current, 'delta');
  assert.equal(sent.length, 0);
  const done = { ...current, status: 'done' };
  await turn.end(done);
  await turn.end(done);
  assert.equal(sent.length, 1);
  assert.equal(toText(sent[0]), 'first **markdown**\nsecond line');
  assert.equal(finalTextOf(done), 'first **markdown**\nsecond line');
});

test('error, cancelled and whitespace-only turns publish nothing', async () => {
  for (const current of [
    activity('error'),
    activity('cancelled'),
    activity('done', [{ kind: 'text', text: ' \n\t ' }]),
    activity('done', [{ kind: 'reasoning', text: 'reasoning only' }]),
  ]) {
    const sent = [];
    const turn = createEcpanFinalTextRenderer().begin(current, {
      chat: 'ecpan:app|u123', send: async content => { sent.push(content); },
    });
    await turn.end(current);
    assert.equal(sent.length, 0);
  }
});

test('renderer uses only the registry-provided attributed sink and does not replay IM tool calls', async () => {
  const calls = [];
  const current = activity('done', [
    { kind: 'tool', callId: 'send-1', name: 'im_reply', args: '{"text":"manual"}', status: 'done', result: '{"status":"confirmed"}' },
    { kind: 'text', text: 'automatic final text' },
  ]);
  const io = {
    chat: 'ecpan:app|u123',
    async send(content) { calls.push({ content }); return { status: 'confirmed' }; },
    async stream() { throw new Error('final-text must not open a stream'); },
  };
  const turn = createEcpanFinalTextRenderer().begin({ ...current, status: 'running' }, io);
  await turn.end(current);
  assert.equal(calls.length, 1);
  assert.equal(toText(calls[0].content), 'automatic final text');
  assert.notEqual(toText(calls[0].content), 'manual');
});
