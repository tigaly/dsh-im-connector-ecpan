import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createEcpanProvider } from '../../src/provider/index.mjs';
import {
  ECPAN_OUTBOUND_LIMITS,
  withEcpanOutboundAttachments,
} from '../../src/provider/ecpan-outbound.mjs';
import { BOT_ID, CHAT_ID, FakeChannel, raw } from './fake-channel.mjs';

const root = join('N:\\pi-tmp', `dsh-ecpan-provider-media-${process.pid}-${randomUUID()}`);
const logger = { warn() {}, error() {} };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
const image = {
  kind: 'image', fileName: 'pixel.png', mediaType: 'image/png', contentBase64: PNG.toString('base64'),
};
const file = {
  kind: 'file', fileName: 'report.pdf', mediaType: 'application/pdf', contentBase64: PDF.toString('base64'),
};

async function setup(t, options = {}) {
  const channel = new FakeChannel();
  const provider = createEcpanProvider({
    expectedAccountId: BOT_ID,
    heartbeatIntervalMs: 60_000,
    logger,
    outboundDirectory: root,
    channelFactory: async () => channel,
    ...options,
  });
  t.after(() => provider.close());
  await provider.start();
  return { provider, channel };
}

test('pure text never creates a staging directory', async t => {
  const { provider, channel } = await setup(t);
  const receipt = await provider.sendMessage({ target: { chatId: CHAT_ID }, text: 'plain' });
  assert.equal(receipt.outcome, 'sent');
  assert.deepEqual(channel.operations, ['text']);
  await assert.rejects(readdir(root), { code: 'ENOENT' });
});

test('text, image and file use real staged bytes in order and clean every path', async t => {
  const { provider, channel } = await setup(t);
  const originalImage = channel.sendImage.bind(channel);
  const originalFile = channel.sendFile.bind(channel);
  channel.sendImage = async request => {
    assert.deepEqual(await readFile(request.filePath), PNG);
    assert.ok(request.filePath.startsWith(`${root}\\attempt-`));
    return originalImage(request);
  };
  channel.sendFile = async request => {
    assert.deepEqual(await readFile(request.filePath), PDF);
    assert.ok(request.filePath.startsWith(`${root}\\attempt-`));
    return originalFile(request);
  };
  const receipt = await provider.sendMessage({
    target: { chatId: CHAT_ID, name: '联系人' },
    text: '请查收', attachments: [image, file], requestId: 'media-1',
  });
  assert.deepEqual(channel.operations, ['text', 'image', 'file']);
  assert.equal(receipt.outcome, 'sent');
  assert.deepEqual(receipt.providerMessageIds, ['sent-1', 'image-1', 'file-2']);
  assert.deepEqual(receipt.text, { messageId: 'sent-1', providerMessageIds: ['sent-1'] });
  assert.deepEqual(receipt.attachments.map(item => item.messageId), ['image-1', 'file-2']);
  assert.ok(receipt.attachments.every(item => item.verifiedInHistory === true));
  assert.ok(receipt.attachments.every(item => /^[a-f0-9]{64}$/u.test(item.sha256)));
  assert.doesNotMatch(JSON.stringify(receipt), /filePath|attempt-|pi-tmp|downloadUrl|fileUrl/iu);
  assert.deepEqual(await readdir(root), []);
});

test('attachment-only sends do not invent text and validate the existing session', async t => {
  const { provider, channel } = await setup(t);
  const receipt = await provider.sendMessage({ target: { chatId: CHAT_ID }, attachments: [image] });
  assert.deepEqual(channel.operations, ['image']);
  assert.equal(receipt.text, null);
  assert.deepEqual(receipt.providerMessageIds, ['image-1']);
  assert.deepEqual(await readdir(root), []);
});

test('a definite later failure returns partial with only the confirmed prefix', async t => {
  const { provider, channel } = await setup(t);
  channel.mediaPlan = [Object.assign(new Error('image rejected'), {
    code: 'ecpan-image-upload-failed', uncertain: false,
  })];
  await assert.rejects(provider.sendMessage({
    target: { chatId: CHAT_ID }, text: 'confirmed text', attachments: [image, file],
  }), error => {
    assert.equal(error.code, 'ecpan-image-upload-failed');
    assert.equal(error.published, 'unknown');
    assert.equal(error.partial, true);
    assert.equal(error.receipt.outcome, 'partial');
    assert.deepEqual(error.receipt.providerMessageIds, ['sent-1']);
    assert.deepEqual(error.receipt.attachments, []);
    return true;
  });
  assert.deepEqual(channel.operations, ['text', 'image']);
  assert.deepEqual(await readdir(root), []);
});

test('an unknown later attachment returns partial with confirmed text and attachment receipts', async t => {
  const { provider, channel } = await setup(t);
  channel.mediaPlan = [
    { messageId: 'image-ok', providerMessageIds: ['image-ok'], verifiedInHistory: true },
    Object.assign(new Error('file outcome unknown'), { code: 'ecpan-send-unconfirmed', uncertain: true }),
  ];
  await assert.rejects(provider.sendMessage({
    target: { chatId: CHAT_ID }, text: 'confirmed text', attachments: [image, file],
  }), error => {
    assert.equal(error.receipt.outcome, 'partial');
    assert.equal(error.partial, true);
    assert.equal(error.uncertain, true);
    assert.equal(error.receipt.verifiedInHistory, true);
    assert.deepEqual(error.receipt.providerMessageIds, ['sent-1', 'image-ok']);
    assert.deepEqual(error.receipt.attachments.map(item => item.messageId), ['image-ok']);
    assert.deepEqual(error.receipt.text, { messageId: 'sent-1', providerMessageIds: ['sent-1'] });
    assert.deepEqual(error.receipt.error, { code: 'ecpan-send-unconfirmed', message: 'file outcome unknown' });
    return true;
  });
  assert.deepEqual(channel.operations, ['text', 'image', 'file']);
  assert.equal(channel.mediaCalls.filter(call => call.kind === 'file').length, 1);
  assert.deepEqual(await readdir(root), []);
});

test('all attachments validate before text and count and size limits fail closed', async t => {
  const { provider, channel } = await setup(t);
  await assert.rejects(provider.sendMessage({
    target: { chatId: CHAT_ID }, text: 'must not send',
    attachments: [image, { ...file, fileName: '..\\escape.pdf' }],
  }), { code: 'ecpan-attachment-name-invalid', published: 'no' });
  assert.deepEqual(channel.operations, []);
  assert.deepEqual(ECPAN_OUTBOUND_LIMITS, {
    maxAttachments: 8,
    maxImageBytes: 10 * 1024 * 1024,
    maxFileBytes: 120 * 1024 * 1024,
    maxTotalBytes: 240 * 1024 * 1024,
  });
  await assert.rejects(withEcpanOutboundAttachments([{
    ...file, contentBase64: Buffer.from('12345').toString('base64'),
  }], async () => {}, {
    directory: root, maxFileBytes: 4,
  }), { code: 'ecpan-attachment-too-large', published: 'no' });
  await assert.rejects(withEcpanOutboundAttachments([image, file], async () => {}, {
    directory: root, maxAttachments: 1,
  }), { code: 'ecpan-attachment-count-exceeded', published: 'no' });
});

test('cleanup failure preserves the provider receipt and exposes only a path-free flag', async () => {
  await mkdir(root, { recursive: true });
  let attempt;
  try {
    const result = await withEcpanOutboundAttachments([image], async () => ({
      outcome: 'sent', providerMessageIds: ['confirmed'],
    }), {
      directory: root,
      cleanup: async path => { attempt = path; throw new Error('controlled cleanup failure'); },
    });
    assert.deepEqual(result, {
      outcome: 'sent', providerMessageIds: ['confirmed'], cleanupPending: true,
    });
    assert.equal((await readdir(attempt)).length, 1);
    assert.doesNotMatch(JSON.stringify(result), /attempt-|pi-tmp/iu);
  } finally {
    if (attempt) await rm(attempt, { recursive: true, force: true });
  }
  assert.deepEqual(await readdir(root), []);
});

test('readMessage paginates backward and history refuses cross-chat records', async t => {
  const { provider, channel } = await setup(t, { historyPageSize: 2 });
  channel.addHistory(0, {
    bEnd: false, msgList: [raw('m3', { sendTime: 3_000 }), raw('m2', { sendTime: 2_000 })],
  }, { forward: false });
  channel.addHistory('m2', {
    bEnd: true, msgList: [raw('m1', { sendTime: 1_000 })],
  }, { forward: false });
  const message = await provider.readMessage({ chatId: CHAT_ID, messageId: 'm1' });
  assert.equal(message.messageId, 'm1');
  assert.deepEqual(channel.historyCalls.map(call => call.lastMsgId), [0, 'm2']);
  channel.historyHandler = async () => ({ bEnd: true, msgList: [raw('other', { chatId: 'u-other' })] });
  await assert.rejects(provider.readHistory({ chatId: CHAT_ID }), { code: 'ecpan-history-chat-mismatch' });
  await assert.rejects(provider.readMessage({ chatId: CHAT_ID, messageId: 'other' }), {
    code: 'ecpan-history-chat-mismatch',
  });
});

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});
