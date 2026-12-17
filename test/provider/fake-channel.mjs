export const BOT_ID = 'bot-account';
export const CHAT_ID = 'u-peer';

export function raw(msgId, {
  chatId = CHAT_ID,
  senderId = 'peer',
  sendTime = 1_000,
  text = msgId,
  type = 1,
  extdata = {},
} = {}) {
  return {
    chatId,
    msgId,
    fromUserId: senderId,
    fromUserName: senderId === BOT_ID ? '当前用户' : '联系人',
    sendTime: String(sendTime),
    msgState: 1,
    message: {
      seqId: `seq-${msgId}`,
      type,
      message: text,
      extdata: typeof extdata === 'string' ? extdata : JSON.stringify(extdata),
    },
  };
}

export function session(lastMsgId = 'm0', chatId = CHAT_ID) {
  return {
    chatId,
    chatName: '联系人',
    isGroupChat: chatId.startsWith('g'),
    lastMsgId,
    disabled: false,
    hasGag: false,
  };
}

function historyKey(chatId, anchor, forward) {
  return `${chatId}:${forward ? 'forward' : 'backward'}:${String(anchor)}`;
}

export class FakeChannel {
  constructor({ sessions = [session()], identity = { userId: BOT_ID, userName: '当前用户' } } = {}) {
    this.sessions = sessions;
    this.identity = identity;
    this.histories = new Map();
    this.historyCalls = [];
    this.sessionCalls = 0;
    this.identityCalls = 0;
    this.supportCalls = 0;
    this.listener = null;
    this.subscribeCalls = 0;
    this.unsubscribeCalls = 0;
    this.closeCalls = 0;
    this.sendCalls = [];
    this.sendPlan = [];
    this.mediaCalls = [];
    this.mediaPlan = [];
    this.operations = [];
    this.supported = true;
    this.userSearch = { users: [], hasMore: false };
    this.groupSearch = { groups: [], hasMore: false };
  }

  addHistory(anchor, result, { chatId = CHAT_ID, forward = true } = {}) {
    this.histories.set(historyKey(chatId, anchor, forward), result);
  }

  async readIdentity() {
    this.identityCalls += 1;
    if (this.identityError) throw this.identityError;
    return structuredClone(this.identity);
  }

  async isSupported() {
    this.supportCalls += 1;
    return this.supported;
  }

  async getSessionList() {
    this.sessionCalls += 1;
    if (this.sessionsError) throw this.sessionsError;
    return structuredClone(this.sessions);
  }

  async getMessageList(options) {
    this.historyCalls.push({ ...options });
    if (this.historyHandler) return this.historyHandler(options);
    const result = this.histories.get(historyKey(options.chatId, options.lastMsgId, options.forward));
    return structuredClone(result ?? { bEnd: true, msgList: [] });
  }

  async findSession(chatId) {
    const matches = this.sessions.filter((entry) => entry.chatId === chatId);
    if (matches.length !== 1) {
      const error = new Error('session not found');
      error.code = 'ecpan-session-not-found';
      throw error;
    }
    return structuredClone(matches[0]);
  }

  async onMessage(listener) {
    this.subscribeCalls += 1;
    this.listener = listener;
    return () => {
      this.unsubscribeCalls += 1;
      if (this.listener === listener) this.listener = null;
    };
  }

  async emit(message) {
    return this.listener?.(message);
  }

  async sendText(options) {
    this.sendCalls.push({ ...options });
    this.operations.push('text');
    const planned = this.sendPlan[this.sendCalls.length - 1];
    if (planned instanceof Error) throw planned;
    if (typeof planned === 'function') return planned(options, this.sendCalls.length);
    if (planned) return structuredClone(planned);
    const id = `sent-${this.sendCalls.length}`;
    return { messageId: id, providerMessageIds: [id], verifiedInHistory: true };
  }

  async sendImage(options) {
    return this.#sendMedia('image', options);
  }

  async sendFile(options) {
    return this.#sendMedia('file', options);
  }

  async #sendMedia(kind, options) {
    this.mediaCalls.push({ kind, ...options });
    this.operations.push(kind);
    const planned = this.mediaPlan[this.mediaCalls.length - 1];
    if (planned instanceof Error) throw planned;
    if (typeof planned === 'function') return planned(options, this.mediaCalls.length);
    if (planned) return structuredClone(planned);
    const id = `${kind}-${this.mediaCalls.length}`;
    return { messageId: id, providerMessageIds: [id], verifiedInHistory: true };
  }

  async searchUsers() {
    return structuredClone(this.userSearch);
  }

  async searchGroups() {
    return structuredClone(this.groupSearch);
  }

  async close() {
    this.closeCalls += 1;
    this.listener = null;
  }
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}
