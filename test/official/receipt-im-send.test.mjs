import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { mountFakeProvider } from './helpers/fake-provider.mjs';

const directTarget = { chat: { id: 'u123', type: 'direct', name: 'Alice' } };

async function loadOfficialImSender() {
  const coreUrl = import.meta.resolve('@deepseek-ai/cordis-plugin-im-core');
  const result = await build({
    entryPoints: [fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-im/src/send.ts'))],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    // Keep one core module identity so its PartialSendError instanceof check
    // sees the exact error thrown through the real EcpanAdapter/Bot pipeline.
    external: ['@deepseek-ai/cordis-plugin-im-core'],
    logLevel: 'silent',
  });
  const code = result.outputFiles[0].text.replaceAll('@deepseek-ai/cordis-plugin-im-core', coreUrl);
  const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
  return (await import(url)).ImSender;
}

test('real ImSender failure maps provider partial to partial with confirmed handle and no retry', async t => {
  const { ctx, bot, provider } = await mountFakeProvider(t);
  const receipt = {
    outcome: 'partial',
    startedAt: '2026-01-01T00:00:00.000Z',
    completedAt: '2026-01-01T00:00:01.000Z',
    messageId: 'text-2',
    providerMessageIds: ['text-1', 'text-2'],
    text: { messageId: 'text-2', providerMessageIds: ['text-1', 'text-2'] },
    attachments: [],
    error: { code: 'ecpan-send-unconfirmed', message: 'later chunk outcome unknown' },
  };
  provider.queueSend(Object.assign(new Error('later chunk outcome unknown'), {
    code: 'ecpan-send-unconfirmed', published: 'unknown', uncertain: true, partial: true, receipt,
  }));
  const ImSender = await loadOfficialImSender();
  const chatKey = `${bot.id}|${directTarget.chat.id}`;
  const chat = { key: chatKey, bot: bot.id, ref: directTarget.chat, source: 'test-source' };
  const sender = new ImSender(ctx, { send: { operationTimeoutMs: 1_000 } }, {
    store: {
      get() { return undefined; },
      chat(key) { return key === chatKey ? chat : undefined; },
    },
    admittingSource(id, ref) {
      return id === bot.id && ref.id === directTarget.chat.id ? { id: 'test-source' } : undefined;
    },
  });
  const result = await sender.send(chatKey, 'two chunks', {});
  assert.equal(result.status, 'partial');
  assert.equal(result.error, 'later chunk outcome unknown');
  assert.deepEqual(result.handle.parts.map(part => part.id), ['text-1', 'text-2']);
  assert.strictEqual(result.handle.state.receipt, receipt);
  assert.equal(provider.sendCalls.length, 1);
});
