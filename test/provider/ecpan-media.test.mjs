import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createEcpanMediaResolver,
  ecpanFileDescriptor,
  ecpanImageDescriptor,
  mediaTypeForName,
} from '../../src/provider/ecpan-media.mjs';
import { normalizeEcpanMessage } from '../../src/provider/ecpan-messages.mjs';

function imageRaw(overrides = {}) {
  return {
    chatId: 'u11518001347559752',
    msgId: 'img-1',
    fromUserId: '11518001347559752',
    fromUserName: '数智01',
    sendTime: String(Date.now()),
    msgState: 1,
    msgType: 1,
    message: {
      seqId: 'seq-img-1',
      type: 2,
      userName: '数智01',
      message: 'https://www.ecpan.cn/sfs/ckfile?digest=fidabc',
      extdata: JSON.stringify({
        fileName: 'shot.png',
        size: 9781,
        width: 361,
        height: 85,
        isOrigin: true,
        isGif: false,
        downloadUrl: 'https://www.ecpan.cn/sfs/ckfile?digest=fidabc',
      }),
    },
    ...overrides,
  };
}

function fileRaw({ group = false, overrides = {} } = {}) {
  const chatId = group ? 'g357210257' : 'u11518001347559752';
  return {
    chatId,
    msgId: 'file-1',
    fromUserId: '11518001347559752',
    fromUserName: '数智01',
    sendTime: String(Date.now()),
    msgState: 1,
    msgType: 1,
    message: {
      seqId: 'seq-file-1',
      type: 43,
      userName: '数智01',
      message: '报告.xlsx',
      extdata: JSON.stringify(group
        ? { fileName: '报告.xlsx', fileSize: '4884', md5: 'md5', userId: '1', fileId: '410738073', type: 2 }
        : { fileName: '报告.xlsx', fileSize: '14585', md5: 'md5', userId: '1151800180193024', code: 'abc123', type: 1 }),
    },
    ...overrides,
  };
}

test('media types come from the file extension', () => {
  assert.equal(mediaTypeForName('a.PNG'), 'image/png');
  assert.equal(mediaTypeForName('b.jpg'), 'image/jpeg');
  assert.equal(mediaTypeForName('c.webp'), 'image/webp');
  assert.equal(mediaTypeForName('d.txt'), null);
  assert.equal(mediaTypeForName(null), null);
});

test('an inbound picture becomes a lazily loaded image source', () => {
  const calls = [];
  const channel = {
    async readPageResource(url, options) {
      calls.push({ url, options });
      return { data: Buffer.from('png'), mediaType: 'image/png' };
    },
  };
  const media = createEcpanMediaResolver({ channel });
  const message = normalizeEcpanMessage(imageRaw(), {
    currentUserId: '1151800180193024',
    currentUserName: '李蔚',
    session: { isGroupChat: false },
    media,
  });
  assert.equal(message.images.length, 1);
  assert.equal(message.files.length, 0);
  assert.equal(message.plainText, false);
  assert.equal(message.images[0].name, 'shot.png');
  assert.equal(message.images[0].mediaType, 'image/png');
  assert.equal(message.images[0].size, 9781);
  assert.equal(message.images[0].width, 361);
  assert.equal(calls.length, 0, 'the picture is not downloaded before it is needed');
  return message.images[0].load({}).then((value) => {
    assert.equal(value.data.toString(), 'png');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://www.ecpan.cn/sfs/ckfile?digest=fidabc');
  });
});

test('single-chat and group files use the right download locator', () => {
  const seen = [];
  const channel = {
    async downloadFile(request) {
      seen.push(request);
      return { data: Buffer.from('xlsx'), name: request.name };
    },
  };
  const direct = normalizeEcpanMessage(fileRaw(), {
    currentUserId: '1151800180193024', currentUserName: '李蔚',
    session: { isGroupChat: false }, media: createEcpanMediaResolver({ channel }),
  });
  const group = normalizeEcpanMessage(fileRaw({ group: true }), {
    currentUserId: '1151800180193024', currentUserName: '李蔚',
    session: { isGroupChat: true }, media: createEcpanMediaResolver({ channel }),
  });
  assert.equal(direct.files.length, 1);
  assert.equal(group.files.length, 1);
  return Promise.all([direct.files[0].load({}), group.files[0].load({})]).then(() => {
    assert.equal(seen[0].isGroup, false);
    assert.equal(seen[0].owner, '1151800180193024');
    assert.equal(seen[0].code, 'abc123');
    assert.equal(seen[1].isGroup, true);
    assert.equal(seen[1].fileId, '410738073');
    assert.equal(seen[1].chatId, 'g357210257');
  });
});

test('media descriptors fail closed without a usable locator', () => {
  assert.equal(ecpanImageDescriptor({ message: { type: 2, message: 'not-a-url' } }).unavailableReason,
    'image-locator-missing');
  const image = ecpanImageDescriptor({ message: { type: 2, message: 'https://www.ecpan.cn/x', extdata: JSON.stringify({ size: 20 * 1024 * 1024 }) } });
  assert.equal(image.unavailableReason, 'image-too-large');
  const missing = ecpanFileDescriptor({
    chatId: 'g1',
    message: { type: 43, message: 'a.txt', extdata: JSON.stringify({ fileName: 'a.txt', fileSize: '1' }) },
  });
  assert.equal(missing.unavailableReason, 'file-locator-missing');
  assert.equal(ecpanFileDescriptor({ message: { type: 1, message: 'text' } }), null);
});

test('a text message keeps plainText and carries no media', () => {
  const message = normalizeEcpanMessage({
    chatId: 'u1',
    msgId: 'm1',
    fromUserId: 'u2',
    sendTime: String(Date.now()),
    message: { seqId: 's1', type: 1, message: '你好', extdata: '{}' },
  }, { currentUserId: 'me', currentUserName: '我', media: createEcpanMediaResolver({ channel: {} }) });
  assert.equal(message.plainText, true);
  assert.equal(message.images.length, 0);
  assert.equal(message.files.length, 0);
});
