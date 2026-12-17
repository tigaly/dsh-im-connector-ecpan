const DEFAULT_ORIGIN = 'http://127.0.0.1:9222';
const DEFAULT_TIMEOUT_MS = 10_000;

function ecpanError(code, message, options = {}) {
  const error = new Error(message, options);
  error.code = code;
  return error;
}

function positiveTimeout(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError('CDP timeout must be a positive integer');
  }
  return value;
}

export function normalizeEcpanCdpOrigin(value = DEFAULT_ORIGIN) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1'
    || url.username || url.password || url.search || url.hash
    || (url.pathname !== '/' && url.pathname !== '')) {
    throw new TypeError('Ecpan CDP origin must be an http://127.0.0.1 origin without a path');
  }
  if (!url.port) throw new TypeError('Ecpan CDP origin must include its loopback port');
  return url.origin;
}

function normalizeDebuggerUrl(value, origin) {
  const expected = new URL(origin);
  const url = new URL(value);
  if (url.protocol !== 'ws:' || url.hostname !== '127.0.0.1'
    || url.port !== expected.port || url.username || url.password) {
    throw ecpanError('ecpan-target-unsafe', '云空间返回了非本机 CDP WebSocket 地址，已拒绝连接。');
  }
  return url.href;
}

export async function discoverEcpanImTarget({
  origin = DEFAULT_ORIGIN,
  fetchImpl = fetch,
  signal,
} = {}) {
  const normalizedOrigin = normalizeEcpanCdpOrigin(origin);
  let response;
  try {
    response = await fetchImpl(`${normalizedOrigin}/json/list`, {
      signal,
      redirect: 'error',
      headers: { accept: 'application/json' },
    });
  } catch (cause) {
    throw ecpanError(
      'ecpan-cdp-unreachable',
      '无法连接云空间 CDP。请确认客户端保持登录，并仅在 127.0.0.1:9222 开启调试端口。',
      { cause },
    );
  }
  if (!response.ok) {
    throw ecpanError('ecpan-cdp-http', `云空间 CDP 目标发现失败：HTTP ${response.status}。`);
  }
  let targets;
  try {
    targets = await response.json();
  } catch (cause) {
    throw ecpanError('ecpan-cdp-invalid', '云空间 CDP 目标列表不是有效 JSON。', { cause });
  }
  if (!Array.isArray(targets)) {
    throw ecpanError('ecpan-cdp-invalid', '云空间 CDP 目标列表格式不正确。');
  }
  const matches = targets.filter((target) => target?.type === 'page'
    && target?.title === 'pc-main'
    && typeof target?.url === 'string'
    && target.url.includes('#/im'));
  if (matches.length === 0) {
    throw ecpanError(
      'ecpan-target-not-found',
      '未找到云空间 pc-main #/im 页面。请保持客户端登录并打开“消息”页面后重试。',
    );
  }
  if (matches.length !== 1) {
    throw ecpanError('ecpan-target-ambiguous', `发现 ${matches.length} 个云空间 IM 页面，无法安全选择。`);
  }
  const [target] = matches;
  if (typeof target.webSocketDebuggerUrl !== 'string' || !target.webSocketDebuggerUrl) {
    throw ecpanError('ecpan-target-invalid', '云空间 IM 页面缺少 CDP WebSocket 地址。');
  }
  return Object.freeze({
    id: typeof target.id === 'string' ? target.id : null,
    title: target.title,
    url: target.url,
    webSocketDebuggerUrl: normalizeDebuggerUrl(target.webSocketDebuggerUrl, normalizedOrigin),
  });
}

function eventData(event) {
  if (typeof event === 'string') return event;
  if (typeof event?.data === 'string') return event.data;
  if (event?.data instanceof ArrayBuffer) return Buffer.from(event.data).toString('utf8');
  if (ArrayBuffer.isView(event?.data)) {
    return Buffer.from(event.data.buffer, event.data.byteOffset, event.data.byteLength).toString('utf8');
  }
  return null;
}

function socketError(code, message, cause) {
  return ecpanError(code, message, { cause });
}

export class EcpanCdpConnection {
  #socket;
  #target;
  #timeoutMs;
  #nextId = 0;
  #pending = new Map();
  #listeners = new Map();
  #closed = false;

  constructor(socket, target, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    this.#socket = socket;
    this.#target = target;
    this.#timeoutMs = positiveTimeout(timeoutMs);
    socket.addEventListener('message', (event) => this.#onMessage(event));
    socket.addEventListener('close', () => this.#failPending(
      socketError('ecpan-cdp-closed', '云空间 CDP 连接已关闭。'),
    ));
    socket.addEventListener('error', (event) => this.#failPending(
      socketError('ecpan-cdp-socket', '云空间 CDP WebSocket 发生错误。', event?.error ?? event),
    ));
  }

  static async connect({
    origin = DEFAULT_ORIGIN,
    fetchImpl = fetch,
    createWebSocket = (url) => new WebSocket(url),
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal,
  } = {}) {
    positiveTimeout(timeoutMs);
    signal?.throwIfAborted();
    const target = await discoverEcpanImTarget({ origin, fetchImpl, signal });
    const socket = createWebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        socket.close();
        reject(socketError('ecpan-cdp-timeout', `连接云空间 CDP 超时（${timeoutMs}ms）。`));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        socket.removeEventListener('open', onOpen);
        socket.removeEventListener('error', onError);
        socket.removeEventListener('close', onClose);
      };
      const onOpen = () => { cleanup(); resolve(); };
      const onError = (event) => {
        cleanup();
        reject(socketError('ecpan-cdp-socket', '无法连接云空间 CDP WebSocket。', event?.error ?? event));
      };
      const onClose = () => {
        cleanup();
        reject(socketError('ecpan-cdp-closed', '云空间 CDP WebSocket 在就绪前关闭。'));
      };
      const onAbort = () => {
        cleanup();
        socket.close();
        reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
      };
      socket.addEventListener('open', onOpen, { once: true });
      socket.addEventListener('error', onError, { once: true });
      socket.addEventListener('close', onClose, { once: true });
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
    const connection = new EcpanCdpConnection(socket, target, { timeoutMs });
    try {
      await connection.request('Runtime.enable');
      return connection;
    } catch (error) {
      connection.close();
      throw error;
    }
  }

  get target() {
    return this.#target;
  }

  on(method, listener) {
    if (typeof listener !== 'function') throw new TypeError('CDP event listener must be a function');
    const listeners = this.#listeners.get(method) ?? new Set();
    listeners.add(listener);
    this.#listeners.set(method, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.#listeners.delete(method);
    };
  }

  request(method, params = {}, { signal, timeoutMs = this.#timeoutMs } = {}) {
    positiveTimeout(timeoutMs);
    if (this.#closed) {
      return Promise.reject(socketError('ecpan-cdp-closed', '云空间 CDP 连接已关闭。'));
    }
    signal?.throwIfAborted();
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        signal?.removeEventListener('abort', onAbort);
        reject(socketError('ecpan-cdp-timeout', `云空间 CDP ${method} 调用超时（${timeoutMs}ms）。`));
      }, timeoutMs);
      const onAbort = () => {
        this.#pending.delete(id);
        clearTimeout(timer);
        reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
      };
      this.#pending.set(id, { resolve, reject, timer, onAbort, method, signal });
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        this.#socket.send(JSON.stringify({ id, method, params }));
      } catch (cause) {
        this.#pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(socketError('ecpan-cdp-send', `无法发送云空间 CDP ${method} 请求。`, cause));
      }
    });
  }

  async evaluate(expression, options = {}) {
    if (typeof expression !== 'string' || !expression.trim()) {
      throw new TypeError('CDP expression must be a non-empty string');
    }
    const response = await this.request('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: false,
    }, options);
    if (response.exceptionDetails) {
      const detail = response.exceptionDetails.exception?.description
        ?? response.exceptionDetails.text
        ?? '未知页面异常';
      throw ecpanError('ecpan-evaluation-failed', `云空间页面执行失败：${detail}`);
    }
    return response.result?.value;
  }

  async isSupported(options = {}) {
    return Boolean(await this.evaluate(`(() => {
      const sdk = window.PCG?.common?.JSSDK;
      if (!sdk || typeof sdk.isSupport !== 'function') return false;
      return sdk.isSupport();
    })()`, options));
  }

  async callJs(module, action, params, options = {}) {
    if (typeof module !== 'string' || !module || typeof action !== 'string' || !action) {
      throw new TypeError('JSSDK module and action are required');
    }
    const args = params === undefined ? [module, action] : [module, action, params];
    return this.evaluate(`(async () => {
      const sdk = window.PCG?.common?.JSSDK;
      if (!sdk || typeof sdk.call !== 'function') {
        throw new Error('window.PCG.common.JSSDK.call 不可用；客户端可能未登录或已升级');
      }
      return await sdk.call(...${JSON.stringify(args)});
    })()`, options);
  }

  async getSessionList(options = {}) {
    const result = await this.callJs('chat', 'getSessionList', undefined, options);
    if (Array.isArray(result)) return result;
    if (Array.isArray(result?.data)) return result.data;
    if (Array.isArray(result?.sessions)) return result.sessions;
    throw ecpanError('ecpan-sessions-invalid', 'chat/getSessionList 未返回会话数组；客户端结构可能已变化。');
  }

  async getMessageList({
    chatId,
    lastMsgId = 0,
    count = 15,
    forward = false,
    includeLastMsg,
    reqId = Date.now(),
    signal,
    timeoutMs,
  } = {}) {
    if (typeof chatId !== 'string' || !chatId.trim()) throw new TypeError('Ecpan chatId is required');
    if (!Number.isSafeInteger(count) || count < 1 || count > 100) {
      throw new TypeError('Ecpan message count must be between 1 and 100');
    }
    if ((typeof lastMsgId !== 'string' && !Number.isSafeInteger(lastMsgId))
      || (typeof lastMsgId === 'string' && !lastMsgId.trim())) {
      throw new TypeError('Ecpan lastMsgId must be 0 or a message id');
    }
    if (typeof forward !== 'boolean') throw new TypeError('Ecpan forward must be a boolean');
    if (!Number.isSafeInteger(reqId) || reqId < 0) throw new TypeError('Ecpan reqId must be a timestamp');
    const result = await this.callJs('chat', 'getMessageListByChatId', {
      chatId: chatId.trim(),
      lastMsgId,
      count,
      reqId,
      forward,
      ...(includeLastMsg === undefined ? {} : { includeLastMsg: includeLastMsg === true }),
    }, { signal, timeoutMs });
    if (result?.retcode !== 0 || !Array.isArray(result?.data?.msgList)
      || typeof result.data.bEnd !== 'boolean') {
      const error = ecpanError(
        'ecpan-history-invalid',
        'chat/getMessageListByChatId 未返回有效的历史消息列表；客户端结构可能已变化。',
      );
      error.providerCode = result?.retcode;
      throw error;
    }
    return result.data;
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#failPending(socketError('ecpan-cdp-closed', '云空间 CDP 连接已关闭。'));
    this.#listeners.clear();
    this.#socket.close();
  }

  #onMessage(event) {
    const raw = eventData(event);
    if (raw === null) return;
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (Number.isSafeInteger(message.id)) {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      clearTimeout(pending.timer);
      pending.signal?.removeEventListener('abort', pending.onAbort);
      if (message.error) {
        const error = ecpanError(
          'ecpan-cdp-protocol',
          `云空间 CDP ${pending.method} 失败：${message.error.message ?? '未知错误'}`,
        );
        error.cdpCode = message.error.code;
        pending.reject(error);
      } else {
        pending.resolve(message.result ?? {});
      }
      return;
    }
    if (typeof message.method !== 'string') return;
    for (const listener of this.#listeners.get(message.method) ?? []) {
      try {
        listener(message.params ?? {}, message);
      } catch {
        // One consumer must not prevent the remaining CDP event consumers.
      }
    }
  }

  #failPending(error) {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.signal?.removeEventListener('abort', pending.onAbort);
      pending.reject(error);
    }
    this.#pending.clear();
  }
}

export const ECPAN_CDP_DEFAULT_ORIGIN = DEFAULT_ORIGIN;
