import test from 'node:test';
import assert from 'node:assert/strict';
import { createProvisionRequest, InputValidationError, parseChatIds } from '../../src/client/validation.mjs';

test('chat IDs accept commas and new lines, trim entries, and deduplicate in order', () => {
  assert.deepEqual(parseChatIds(' u123, g456\r\nu123\nu-peer,g-group_1 '), [
    'u123', 'g456', 'u-peer', 'g-group_1',
  ]);
});

test('chat IDs reject blank input and empty separator items', () => {
  for (const value of ['', '  ', ',', 'u123,,g456', 'u123,', 'u123\n\ng456']) {
    assert.throws(() => parseChatIds(value), InputValidationError, value);
  }
  assert.throws(() => parseChatIds(''), { code: 'chats-required' });
  assert.throws(() => parseChatIds('u123,,g456'), { code: 'chats-empty-item' });
});

test('chat IDs reject wrong prefixes, whitespace, punctuation, and unbounded values', () => {
  for (const value of ['u', 'g', 'U123', 'x123', 'u 123', 'g/123', 'u<script>', `u${'1'.repeat(128)}`]) {
    assert.throws(() => parseChatIds(value), { code: 'chats-invalid' }, value);
  }
});

test('provision request is disabled and limited to the exact chat allowlist', () => {
  const request = createProvisionRequest('  云空间助手  ', 'u123,g456,u123');
  assert.deepEqual(request, {
    platform: 'ecpan',
    label: '云空间助手',
    enabled: false,
    access: { chats: ['u123', 'g456'], users: [], writable: true },
    admitOwner: false,
  });
  assert.equal('dispatch' in request.access, false);
  assert.equal('appId' in request, false);
  assert.equal('secret' in request, false);
  assert.throws(() => createProvisionRequest(' ', 'u123'), { code: 'label-required' });
});
