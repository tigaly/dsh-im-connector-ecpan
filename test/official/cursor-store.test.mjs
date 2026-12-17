import test from 'node:test';
import assert from 'node:assert/strict';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import {
  ECPAN_CURSOR_DOMAIN,
  ecpanCursorKey,
  openOfficialCursorStore,
} from '../../src/official/cursor-store.mjs';
import { ecpanAppId } from '../../src/official/identity.mjs';

const origin = 'http://127.0.0.1:9222';
const accountA = 'raw-account-A';
const accountB = 'raw-account-B';
const appA = ecpanAppId(origin, accountA);
const appB = ecpanAppId(origin, accountB);

function cursor(messageId, chatId = 'u-peer', baselineOnly = false) {
  return { chatId, messageId, sentAt: 1_000, baselineOnly };
}

class FakeDomainFacility {
  records = new Map();
  openCalls = 0;
  closeCalls = 0;
  active = 0;
  specs = [];

  async open(spec) {
    assert.equal(this.active, 0, 'the production single-open rule is reproduced by the fake');
    this.openCalls += 1;
    this.active += 1;
    this.specs.push(spec);
    for (const record of this.records.values()) spec.tables.cursors.valueSchema.parse(record);
    const records = this.records;
    return {
      table(name) {
        assert.equal(name, 'cursors');
        return {
          entries: () => [...records.entries()].map(([key, value]) => [key, structuredClone(value)]),
          async put(key, value) {
            records.set(key, structuredClone(spec.tables.cursors.valueSchema.parse(value)));
          },
        };
      },
      close: async () => {
        this.active -= 1;
        this.closeCalls += 1;
      },
    };
  }
}

test('official cursor domain shares one handle, isolates hashed accounts and survives a full close/reopen', async () => {
  const facility = new FakeDomainFacility();
  const stores = [];
  try {
    const [first, second] = await Promise.all([
      openOfficialCursorStore(facility, appA),
      openOfficialCursorStore(facility, appB),
    ]);
    stores.push(first, second);
    assert.equal(facility.openCalls, 1);
    assert.equal(facility.active, 1);
    assert.equal(facility.specs[0], ECPAN_CURSOR_DOMAIN);
    assert.equal(ECPAN_CURSOR_DOMAIN.version, 1);
    assert.equal(ECPAN_CURSOR_DOMAIN.compatibleVersions, undefined);

    await first.save(cursor('a-1', 'u-shared', true));
    await second.save(cursor('b-1', 'u-shared'));
    assert.deepEqual(await first.load(), [cursor('a-1', 'u-shared', true)]);
    assert.deepEqual(await second.load(), [cursor('b-1', 'u-shared')]);
    const serialized = JSON.stringify([...facility.records]);
    assert.equal(serialized.includes(accountA), false);
    assert.equal(serialized.includes(accountB), false);
    assert.equal(serialized.includes('Cookie'), false);
    assert.equal(serialized.includes('secret'), false);
    assert.ok(facility.records.has(ecpanCursorKey(appA, 'u-shared')));
    assert.ok(facility.records.has(ecpanCursorKey(appB, 'u-shared')));
    for (const key of facility.records.keys()) assert.match(key, /^[a-zA-Z0-9_-]+$/);

    const firstClose = first.close();
    assert.strictEqual(first.close(), firstClose);
    await firstClose;
    assert.equal(facility.closeCalls, 0, 'another account still owns the shared domain');
    await assert.rejects(first.load(), { code: 'ecpan-cursor-store-closed' });
    await second.close();
    assert.equal(facility.closeCalls, 1);
    assert.equal(facility.active, 0);

    const reopened = await openOfficialCursorStore(facility, appA);
    stores.push(reopened);
    assert.equal(facility.openCalls, 2);
    assert.deepEqual(await reopened.load(), [cursor('a-1', 'u-shared', true)]);
    await reopened.close();
    assert.equal(facility.closeCalls, 2);
  } finally {
    for (const store of stores) await store.close();
  }
});

test('official cursor storage rejects schema drift and a cross-account key alias fail-closed', async () => {
  const schema = ECPAN_CURSOR_DOMAIN.tables.cursors.valueSchema;
  assert.throws(() => schema.parse({
    version: 1,
    appId: appA,
    ...cursor('m1'),
    secret: 'must-not-be-stored',
  }), error => {
    assert.equal(error.code, 'ecpan-cursor-invalid');
    assert.equal(error.message.includes('must-not-be-stored'), false);
    return true;
  });
  assert.throws(() => schema.parse({ version: 2, appId: appA, ...cursor('m1') }), {
    code: 'ecpan-cursor-invalid',
  });

  const facility = new FakeDomainFacility();
  const store = await openOfficialCursorStore(facility, appA);
  try {
    facility.records.set(ecpanCursorKey(appA, 'u-peer'), {
      version: 1,
      appId: appB,
      ...cursor('wrong-account-position'),
    });
    await assert.rejects(store.load(), { code: 'ecpan-cursor-account-mismatch' });
  } finally {
    await store.close();
  }
});

test('the schema and safe keys run through the real DSH DomainFacility over an isolated in-memory unit', async () => {
  const medium = { cursors: {} };
  const descriptors = [];
  const unit = {
    async loadAll() { return { tables: { cursors: structuredClone(medium.cursors) }, global: null }; },
    async putRecord(table, key, value) {
      assert.equal(table, 'cursors');
      assert.match(key, /^[a-zA-Z0-9_-]+$/);
      medium.cursors[key] = structuredClone(value);
    },
    async close() {},
  };
  const ctx = {
    storage: { backend: { get: name => {
      assert.equal(name, 'isolated');
      return { kv: { async open(descriptor) { descriptors.push(descriptor); return unit; } } };
    } } },
    emit() {},
    logger: { warn() {}, error() {} },
  };
  const facility = new DomainFacility(ctx, { backend: 'isolated' });
  const first = await openOfficialCursorStore(facility, appA);
  await first.save(cursor('durable-1', 'u.with/unsafe path', true));
  assert.deepEqual(await first.load(), [cursor('durable-1', 'u.with/unsafe path', true)]);
  await first.close();

  const reopened = await openOfficialCursorStore(facility, appA);
  try {
    assert.deepEqual(await reopened.load(), [cursor('durable-1', 'u.with/unsafe path', true)]);
    assert.equal(descriptors.length, 2);
    assert.equal(descriptors[0].name, 'im_connector_ecpan_cursors');
    assert.equal(descriptors[0].version, 1);
    assert.equal(descriptors[0].layout, 'per-record');
  } finally {
    await reopened.close();
  }
});
