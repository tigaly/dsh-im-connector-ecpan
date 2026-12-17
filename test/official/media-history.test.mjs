import test from 'node:test';
import assert from 'node:assert/strict';
import { h, toText } from '@deepseek-ai/cordis-plugin-im-core';
import { mountFakeProvider, normalizedMessage } from './helpers/fake-provider.mjs';
import { normalizedMessageToInbound } from '../../src/official/adapter.mjs';

const target = { chat: { id: 'u123', type: 'direct', name: 'Alice' } };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');

function flatten(root) {
  const result = [];
  const stack = [root];
  while (stack.length) {
    const element = stack.pop();
    result.push(element);
    stack.push(...[...element.children].reverse());
  }
  return result;
}

test('real core prepare/upload/mode/sendPayload sends text, image and file without bypassing provider', async t => {
  const { bot, provider } = await mountFakeProvider(t);
  const result = await bot.send(target, [
    h('p', '请查收'),
    h('img', { src: `data:image/png;base64,${PNG.toString('base64')}`, alt: 'pixel.png' }),
    h('file', { src: `data:application/pdf;base64,${PDF.toString('base64')}`, name: 'report.pdf' }),
  ], { idempotencyKey: 'media-request-1' });
  assert.equal(provider.sendCalls.length, 1);
  assert.deepEqual(provider.sendCalls[0], {
    target: { chatId: 'u123', name: 'Alice' },
    text: '请查收',
    attachments: [
      { kind: 'image', fileName: 'pixel.png', mediaType: 'image/png', contentBase64: PNG.toString('base64') },
      { kind: 'file', fileName: 'report.pdf', mediaType: 'application/pdf', contentBase64: PDF.toString('base64') },
    ],
    requestId: 'media-request-1',
  });
  assert.equal(result.handle.parts[0].kind, 'media');
  assert.equal(result.handle.parts[0].id, 'provider-message-1');
});

test('core sends attachment-only payloads and unknown media outcomes are never retried', async t => {
  const { bot, provider } = await mountFakeProvider(t);
  const result = await bot.send(target, h('img', {
    src: `data:image/png;base64,${PNG.toString('base64')}`, alt: 'pixel.png',
  }));
  assert.equal(provider.sendCalls[0].text, '');
  assert.equal(provider.sendCalls[0].attachments.length, 1);
  assert.equal(result.handle.parts.length, 1);

  provider.queueSend(Object.assign(new Error('media outcome unknown'), {
    code: 'ecpan-send-unconfirmed', uncertain: true,
  }));
  await assert.rejects(bot.send(target, h('file', {
    src: `data:application/pdf;base64,${PDF.toString('base64')}`, name: 'report.pdf',
  })), error => error.published === 'unknown' && error.kind === 'retryable');
  assert.equal(provider.sendCalls.length, 2);
  assert.equal(provider.sendCalls[1].attachments[0].kind, 'file');
});

test('adapter upload enforces the 10 MiB image bound before provider work', async t => {
  const { bot, provider } = await mountFakeProvider(t);
  const maximum = 10 * 1024 * 1024;
  const oversizedEncoding = 'A'.repeat(4 * Math.ceil(maximum / 3) + 4);
  await assert.rejects(bot.upload(
    { kind: 'image', src: `data:image/png;base64,${oversizedEncoding}`, meta: { name: 'large.png' } },
    'u123',
    {
      target,
      signal: new AbortController().signal,
      async fetch() { throw new Error('the unbounded prepare fetcher must not be used'); },
    },
  ), error => error.code === 'ecpan-attachment-too-large' && error.kind === 'limit' && error.published === 'no');
  assert.equal(provider.sendCalls.length, 0);
});

test('inbound image and file use lazy bot/message scoped satori routes with real bytes', async t => {
  const { ctx, provider } = await mountFakeProvider(t);
  const sessions = [];
  ctx.on('satori/receive', session => sessions.push(session));
  const loads = [];
  await provider.emit(normalizedMessage({
    providerMessageType: 43,
    content: 'provider-locator-not-model-text',
    plainText: false,
    images: [{
      name: 'pixel.png', mediaType: 'image/png', size: PNG.length,
      async load(options) {
        loads.push({ kind: 'image', options });
        return { data: PNG, mediaType: 'image/png' };
      },
    }],
    files: [{
      name: 'report.pdf', size: PDF.length,
      async load(options) {
        loads.push({ kind: 'file', options });
        return { data: PDF, mediaType: 'application/pdf' };
      },
    }],
  }));
  const media = flatten(sessions[0].message.content).filter(element => ['img', 'file'].includes(element.type));
  assert.equal(media.length, 2);
  assert.equal(loads.length, 0, 'mapping the message must not fetch either resource');
  assert.ok(media.every(element => element.attrs.src.startsWith('satori:ecpan/account-1/_ecpan/media/')));
  assert.notEqual(media[0].attrs.src, media[1].attrs.src);

  const imageResponse = await ctx.satori.handleInternalRoute(new Request(media[0].attrs.src));
  assert.equal(imageResponse.status, 200);
  assert.equal(imageResponse.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await imageResponse.arrayBuffer()), PNG);
  assert.equal(loads.length, 1);
  const fileResponse = await ctx.satori.handleInternalRoute(new Request(media[1].attrs.src));
  assert.equal(fileResponse.status, 200);
  assert.equal(fileResponse.headers.get('content-type'), 'application/pdf');
  assert.deepEqual(Buffer.from(await fileResponse.arrayBuffer()), PDF);
  assert.equal(loads.length, 2);

  const wrongBot = media[0].attrs.src.replace('/account-1/', '/another-account/');
  assert.equal((await ctx.satori.handleInternalRoute(new Request(wrongBot))).status, 404);
  const wrongToken = media[0].attrs.src.replace(/[^/]+$/u, 'invalid-token');
  assert.equal((await ctx.satori.handleInternalRoute(new Request(wrongToken))).status, 404);
  assert.equal(loads.length, 2, 'unauthorized or unknown routes never invoke media loaders');
});

test('unavailable locators remain explicit text and failed lazy reads never fabricate success', async t => {
  const { ctx, provider } = await mountFakeProvider(t);
  const sessions = [];
  ctx.on('satori/receive', session => sessions.push(session));
  await provider.emit(normalizedMessage({
    providerMessageType: 2,
    content: 'not-a-usable-url',
    plainText: false,
    images: [{ name: 'missing.png', unavailableReason: 'image-locator-missing' }],
  }));
  assert.match(toText(sessions[0].message.content), /image-locator-missing/);
  assert.match(toText(sessions[0].message.content), /missing\.png/);
  assert.equal(flatten(sessions[0].message.content).some(element => element.type === 'img'), false);

  await provider.emit(normalizedMessage({
    messageId: 'message-2', providerMessageId: 'message-2', providerSeqId: 'sequence-2',
    providerMessageType: 43, plainText: false,
    files: [{ name: 'broken.pdf', async load() { throw new Error('provider download failed'); } }],
  }));
  const file = flatten(sessions[1].message.content).find(element => element.type === 'file');
  const response = await ctx.satori.handleInternalRoute(new Request(file.attrs.src));
  assert.equal(response.status, 502);
  assert.match(await response.text(), /unavailable/);
});

test('redelivery and history rereads reuse the exact internal URL for the same message resource', async t => {
  const { ctx, bot } = await mountFakeProvider(t);
  const message = normalizedMessage({
    providerMessageType: 2,
    content: 'locator', plainText: false,
    images: [{ name: 'pixel.png', async load() { return { data: PNG, mediaType: 'image/png' }; } }],
  });
  const first = normalizedMessageToInbound(message, bot.selfId, bot);
  const second = normalizedMessageToInbound({
    ...message,
    images: [{ name: 'pixel.png', async load() { return { data: PDF, mediaType: 'image/png' }; } }],
  }, bot.selfId, bot);
  const firstUrl = flatten(first.content).find(element => element.type === 'img').attrs.src;
  const secondUrl = flatten(second.content).find(element => element.type === 'img').attrs.src;
  assert.equal(secondUrl, firstUrl);
  const response = await ctx.satori.handleInternalRoute(new Request(secondUrl));
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), PDF, 'the stable URL uses the latest lazy descriptor');

  const otherMessage = normalizedMessageToInbound({
    ...message, messageId: 'other-message', providerMessageId: 'other-message',
  }, bot.selfId, bot);
  const otherUrl = flatten(otherMessage.content).find(element => element.type === 'img').attrs.src;
  assert.notEqual(otherUrl, firstUrl);
});

test('consecutive proxied getMessage calls share one registry and both resources stay downloadable', async t => {
  const { ctx, bot, provider } = await mountFakeProvider(t);
  const imageMessage = (id, data) => normalizedMessage({
    messageId: id, providerMessageId: id, providerSeqId: `seq-${id}`,
    providerMessageType: 2, content: 'locator', plainText: false,
    images: [{ name: `${id}.png`, mediaType: 'image/png', async load() { return { data, mediaType: 'image/png' }; } }],
  });
  provider.messageResults.push(
    imageMessage('history-image-1', PNG),
    imageMessage('history-image-2', PDF),
    imageMessage('history-image-1', PNG),
  );
  // A fresh proxy per call deterministically reproduces Cordis/isolate behavior.
  const first = await new Proxy(bot, {}).getMessage(target.chat, 'history-image-1');
  const second = await new Proxy(bot, {}).getMessage(target.chat, 'history-image-2');
  const firstUrl = flatten(first.content).find(element => element.type === 'img').attrs.src;
  const secondUrl = flatten(second.content).find(element => element.type === 'img').attrs.src;
  assert.notEqual(secondUrl, firstUrl);

  const firstResponse = await ctx.satori.handleInternalRoute(new Request(firstUrl));
  const secondResponse = await ctx.satori.handleInternalRoute(new Request(secondUrl));
  assert.equal(firstResponse.status, 200);
  assert.equal(secondResponse.status, 200);
  assert.deepEqual(Buffer.from(await firstResponse.arrayBuffer()), PNG);
  assert.deepEqual(Buffer.from(await secondResponse.arrayBuffer()), PDF);

  const reread = await new Proxy(bot, {}).getMessage(target.chat, 'history-image-1');
  const rereadUrl = flatten(reread.content).find(element => element.type === 'img').attrs.src;
  assert.equal(rereadUrl, firstUrl);
  assert.equal((await ctx.satori.handleInternalRoute(new Request(rereadUrl))).status, 200);
});

test('adapter getMessage/getMessageList preserve pagination and reject cross-chat messages', async t => {
  const { bot, provider } = await mountFakeProvider(t);
  const first = normalizedMessage({ messageId: 'history-1', providerMessageId: 'history-1', content: 'first' });
  const second = normalizedMessage({
    messageId: 'history-2', providerMessageId: 'history-2', providerSeqId: 'history-seq-2', content: 'second',
  });
  provider.historyPages.push({ messages: [first, second], next: 'history-1', bEnd: false });
  const page = await bot.getMessageList(target.chat, 'cursor-1', 2);
  assert.deepEqual(provider.historyCalls, [{
    chatId: 'u123', cursor: 'cursor-1', limit: 2, direction: 'backward',
  }]);
  assert.deepEqual(page.data.map(message => message.id), ['history-1', 'history-2']);
  assert.equal(page.next, 'history-1');

  provider.messageResults.push(first);
  const one = await bot.getMessage(target.chat, 'history-1');
  assert.equal(one.id, 'history-1');
  assert.deepEqual(provider.messageCalls, [{ chatId: 'u123', messageId: 'history-1' }]);

  provider.messageResults.push(normalizedMessage({ conversationId: 'u-other' }));
  await assert.rejects(bot.getMessage(target.chat, 'message-1'), error => {
    assert.equal(error.code, 'ecpan-history-chat-mismatch');
    assert.equal(error.kind, 'permission');
    return true;
  });
  await assert.rejects(bot.members(target.chat), error => error.code === 'capability-unavailable');
});
