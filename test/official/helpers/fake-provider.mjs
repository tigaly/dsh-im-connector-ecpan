import { Context } from '@deepseek-ai/cordis';
import { Satori } from '@deepseek-ai/cordis-plugin-im-core';
import { EcpanAdapter } from '../../../src/official/adapter.mjs';
import { createEcpanSecret, ecpanAppId } from '../../../src/official/identity.mjs';
import { DEFAULT_ECPAN_OPTIONS } from '../../../src/official/options.mjs';
import { createMemoryCursorStore } from '../../../src/provider/cursor-store.mjs';

export class FakeProvider {
  constructor(options, identity) {
    this.options = options;
    this.identity = identity;
    this.startCalls = 0;
    this.closeCalls = 0;
    this.sendCalls = [];
    this.sendBehaviors = [];
    this.historyCalls = [];
    this.messageCalls = [];
    this.historyPages = [];
    this.messageResults = [];
    this.startupMessages = [];
    this.sequence = 0;
  }

  async start() {
    this.startCalls += 1;
    if (this.startError) throw this.startError;
    this.options.onStatus?.({ ready: true, connectionState: 'connected' });
    for (const message of this.startupMessages) await this.emit(message);
  }

  status() {
    return {
      ready: this.closeCalls === 0,
      connectionState: this.closeCalls === 0 ? 'connected' : 'closed',
      lastError: null,
      accountGeneration: 1,
    };
  }

  async close() {
    this.closeCalls += 1;
    this.options.onStatus?.({ ready: false, connectionState: 'closed' });
  }

  async emit(message) {
    return this.options.onMessage(message);
  }

  queueSend(behavior) {
    this.sendBehaviors.push(behavior);
  }

  async sendMessage(request) {
    this.sendCalls.push(request);
    const behavior = this.sendBehaviors.shift();
    if (behavior instanceof Error) throw behavior;
    if (typeof behavior === 'function') return behavior(request);
    if (behavior !== undefined) return behavior;
    const messageId = `provider-message-${++this.sequence}`;
    return {
      outcome: 'sent',
      messageId,
      providerMessageIds: [messageId],
      verifiedInHistory: true,
      sentAt: 1_700_000_000_001,
    };
  }

  async readHistory(request) {
    this.historyCalls.push(request);
    const behavior = this.historyPages.shift();
    if (behavior instanceof Error) throw behavior;
    if (typeof behavior === 'function') return behavior(request);
    return behavior ?? { messages: [], bEnd: true };
  }

  async readMessage(request) {
    this.messageCalls.push(request);
    const behavior = this.messageResults.shift();
    if (behavior instanceof Error) throw behavior;
    if (typeof behavior === 'function') return behavior(request);
    if (!behavior) {
      const error = new Error('message not found');
      error.code = 'ecpan-message-not-found';
      throw error;
    }
    return behavior;
  }
}

export function normalizedMessage(overrides = {}) {
  return {
    messageId: 'message-1',
    providerMessageId: 'message-1',
    providerSeqId: 'sequence-1',
    providerMessageType: 1,
    conversationId: 'u123',
    kind: 'direct',
    chatName: 'Alice',
    groupId: null,
    groupName: null,
    senderId: 'alice-id',
    senderAlternateId: 'alice-alternate-id',
    senderName: 'Alice',
    senderIsBot: false,
    content: 'hello',
    originalContent: 'hello',
    plainText: true,
    sentAt: 1_700_000_000_000,
    addressed: true,
    mentionKind: 'direct',
    todoCandidate: true,
    memoEligible: true,
    quoteStatus: 'none',
    quoteTargetId: null,
    quoteSenderUserId: null,
    progressNotice: false,
    images: [],
    files: [],
    ...overrides,
  };
}

export async function mountFakeProvider(t, {
  accountId = 'account-1',
  displayName = 'Local Account',
  startupMessages = [],
  startError = null,
  cursorStore = null,
  observe = null,
  registry = null,
} = {}) {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const providers = [];
  const cursorStores = [];
  class TestEcpanAdapter extends EcpanAdapter {
    // The production default is the module-wide registry; tests opt in explicitly
    // so one test's connected provider can never become another test's bot.
    providerRegistry = registry;

    async openCursorStore() {
      if (cursorStore) {
        cursorStores.push(cursorStore);
        return cursorStore;
      }
      const memory = createMemoryCursorStore();
      const store = {
        load: () => memory.load(),
        save: value => memory.save(value),
        async close() {},
      };
      cursorStores.push(store);
      return store;
    }

    async createProvider(options) {
      const provider = new FakeProvider(options, { accountId, displayName });
      provider.startupMessages = [...startupMessages];
      provider.startError = startError;
      providers.push(provider);
      return provider;
    }
  }
  await ctx.plugin(Satori);
  observe?.(ctx);
  await ctx.plugin(TestEcpanAdapter, {
    appId: ecpanAppId(DEFAULT_ECPAN_OPTIONS.origin, accountId),
    secret: createEcpanSecret(accountId),
    ...DEFAULT_ECPAN_OPTIONS,
  });
  const bot = ctx.bots.find(candidate => candidate instanceof TestEcpanAdapter);
  if (!bot) throw new Error('fake Ecpan adapter did not mount');
  const provider = providers[0];
  if (!provider) throw new Error('fake Ecpan provider was not created');
  return { ctx, bot, provider, providers, cursorStores };
}
