/**
 * Durable intake position for one chat. The store is account-scoped by its
 * owner; the provider never puts credentials or account ids in this record.
 *
 * Cursor store contract:
 *   load(): Promise<EcpanCursor[]> — one current cursor per chat.
 *   save(cursor): Promise<void> — resolves only after the cursor is durable.
 *
 * The owner, rather than the provider, controls store disposal. Provider.close
 * drains every load/save operation it started before resolving.
 */

function invalidCursor(message = 'Ecpan cursor record is invalid') {
  return Object.assign(new TypeError(message), { code: 'ecpan-cursor-invalid' });
}

function cleanStoredId(value) {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

/** Validate and detach a cursor crossing the provider/store boundary. */
export function normalizeEcpanCursor(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidCursor();
  const keys = Object.keys(value).sort();
  if (keys.join(',') !== 'baselineOnly,chatId,messageId,sentAt'
    || !cleanStoredId(value.chatId) || !cleanStoredId(value.messageId)
    || !Number.isSafeInteger(value.sentAt) || value.sentAt < 0
    || typeof value.baselineOnly !== 'boolean') {
    throw invalidCursor();
  }
  return {
    chatId: value.chatId,
    messageId: value.messageId,
    sentAt: value.sentAt,
    baselineOnly: value.baselineOnly,
  };
}

export function assertEcpanCursorStore(store) {
  if (!store || typeof store.load !== 'function' || typeof store.save !== 'function') {
    throw Object.assign(new TypeError('Ecpan cursorStore must implement load() and save(cursor)'), {
      code: 'ecpan-cursor-store-invalid',
    });
  }
  return store;
}

/**
 * Isolated-test store. A production adapter must inject its DSH storageDomain
 * implementation instead; constructing a provider without one is deliberately
 * process-local and cannot claim restart durability across store instances.
 */
export function createMemoryCursorStore(initial = []) {
  if (!Array.isArray(initial)) throw new TypeError('Ecpan memory cursors must be an array');
  const records = new Map();
  for (const value of initial) {
    const cursor = normalizeEcpanCursor(value);
    if (records.has(cursor.chatId)) throw invalidCursor('Ecpan memory cursors contain a duplicate chat');
    records.set(cursor.chatId, cursor);
  }
  let writes = Promise.resolve();
  return Object.freeze({
    async load() {
      await writes;
      return [...records.values()].map(cursor => ({ ...cursor }));
    },
    save(value) {
      const cursor = normalizeEcpanCursor(value);
      const write = writes.then(() => {
        records.set(cursor.chatId, { ...cursor });
      });
      writes = write.catch(() => {});
      return write;
    },
  });
}
