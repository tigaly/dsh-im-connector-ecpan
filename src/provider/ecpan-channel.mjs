import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { EcpanCdpConnection, ECPAN_CDP_DEFAULT_ORIGIN } from './cdp-client.mjs';
import { isConfirmedEcpanOutbound } from './ecpan-messages.mjs';

/**
 * Namespace of this package's page-global CDP binding and JSSDK subscription
 * slot. It must stay distinct from the legacy `__dshEcpan*` names.
 */
export const PAGE_GLOBAL_PREFIX = '__dshEcpanConnector';

let nextChannelId = 0;

function channelError(code, message, options = {}) {
  const error = new Error(message, options);
  error.code = code;
  return error;
}

function parseExtdataForConfirm(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function unconfirmedSendError(cause, callback = null) {
  const error = channelError(
    'ecpan-send-unconfirmed',
    '云空间已尝试发送，但结果未确认，请核对聊天历史，不要自动重试。',
    { cause },
  );
  error.callback = callback;
  error.uncertain = true;
  return error;
}

function localMessageSnapshot(message) {
  if (!message || typeof message !== 'object') return null;
  return {
    chatId: message.chatId ?? null,
    fromUserId: message.fromUserId ?? null,
    msgId: message.msgId ?? null,
    msgState: message.msgState ?? null,
    message: message.message && typeof message.message === 'object' ? {
      seqId: message.message.seqId ?? null,
      type: message.message.type ?? null,
      message: message.message.message ?? null,
    } : null,
  };
}

export class EcpanChannel {
  #connection;
  #logger;
  #identity;
  #listeners = new Set();
  // The legacy @xmanrui/dsh-im package installs `__dshEcpanMessage<n>` and
  // `__dshEcpanSubscription<n>` in the same page. Both bundles start their
  // counter at 1, so sharing those names lets one implementation `bus.off()`
  // the other's live subscription. Keep this package in its own namespace.
  // The per-instance token keeps the CDP binding name unique across reloads
  // (a stale instance must never `Runtime.removeBinding` a live successor's
  // name) and lets close() prove the page slot is still its own.
  #pageToken = randomUUID().replace(/-/g, '').slice(0, 8);
  #pageStartedAt = Date.now();
  #binding = `${PAGE_GLOBAL_PREFIX}Message${++nextChannelId}${this.#pageToken}`;
  #globalKey = `${PAGE_GLOBAL_PREFIX}Subscription${nextChannelId}`;
  #bindingInstalled = false;
  #offBindingEvent = null;
  #groupTokens = new Map();
  #closed = false;

  constructor({ connection, identity, logger = console }) {
    if (!connection) throw new TypeError('EcpanChannel requires a CDP connection');
    this.#connection = connection;
    this.#identity = identity;
    this.#logger = logger;
  }

  static async connect(options = {}) {
    const connection = options.connection ?? await EcpanCdpConnection.connect({
      origin: options.origin ?? ECPAN_CDP_DEFAULT_ORIGIN,
      fetchImpl: options.fetchImpl,
      createWebSocket: options.createWebSocket,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });
    try {
      if (!await connection.isSupported({ signal: options.signal })) {
        throw channelError('ecpan-bridge-unavailable', '云空间原生 JSSDK 桥不可用，请保持客户端登录并打开消息页面。');
      }
      const identity = await connection.evaluate(`(() => ({
        userId: window.Cookies?.get('userId') || window.G_STORE?.uid || null,
        userName: window.Cookies?.get('userName') || window.G_STORE?.name || null,
      }))()`, { signal: options.signal });
      if (typeof identity?.userId !== 'string' || !identity.userId
        || typeof identity?.userName !== 'string' || !identity.userName) {
        throw channelError('ecpan-identity-unavailable', '无法读取云空间当前登录用户，请确认登录状态后重试。');
      }
      return new EcpanChannel({ connection, identity, logger: options.logger });
    } catch (error) {
      connection.close();
      throw error;
    }
  }

  get target() { return this.#connection.target; }
  get identity() { return structuredClone(this.#identity); }

  async readIdentity(options = {}) {
    const identity = await this.#connection.evaluate(`(() => ({
      userId: window.Cookies?.get('userId') || window.G_STORE?.uid || null,
      userName: window.Cookies?.get('userName') || window.G_STORE?.name || null,
    }))()`, options);
    if (typeof identity?.userId !== 'string' || !identity.userId
      || typeof identity?.userName !== 'string' || !identity.userName) {
      throw channelError('ecpan-identity-unavailable', '无法读取云空间当前登录用户，请确认登录状态后重试。');
    }
    return identity;
  }

  isSupported(options = {}) {
    return this.#connection.isSupported(options);
  }

  getSessionList(options = {}) {
    return this.#connection.getSessionList(options);
  }

  getMessageList(options = {}) {
    return this.#connection.getMessageList(options);
  }

  /**
   * Read a Cloud Space HTTP resource through the signed-in page.
   *
   * Picture URLs only resolve with the client's own cookies; a direct Node
   * request is answered with `601`. The page therefore fetches the bytes and
   * hands them back as base64, bounded by `maxBytes`.
   */
  async readPageResource(url, { maxBytes = 10 * 1024 * 1024, signal, timeoutMs = 60_000 } = {}) {
    if (typeof url !== 'string' || !url) throw new TypeError('Ecpan resource URL is required');
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new TypeError('maxBytes must be positive');
    const payload = await this.#connection.evaluate(`(async () => {
      try {
        const response = await fetch(${JSON.stringify(url)}, { credentials: 'include' });
        if (!response.ok) return { ok: false, status: response.status };
        const buffer = await response.arrayBuffer();
        if (buffer.byteLength > ${JSON.stringify(maxBytes)}) {
          return { ok: false, tooLarge: true, bytes: buffer.byteLength };
        }
        const bytes = new Uint8Array(buffer);
        let binary = '';
        const chunk = 0x8000;
        for (let index = 0; index < bytes.length; index += chunk) {
          binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunk));
        }
        return {
          ok: true,
          bytes: buffer.byteLength,
          contentType: response.headers.get('content-type'),
          base64: btoa(binary),
        };
      } catch (error) {
        return { ok: false, error: String(error) };
      }
    })()`, { signal, timeoutMs });
    if (!payload?.ok) {
      if (payload?.tooLarge) {
        throw channelError('ecpan-resource-too-large', `云空间资源超过本地读取上限：${payload.bytes} 字节。`);
      }
      throw channelError('ecpan-resource-failed', `云空间资源读取失败：${payload?.status ?? payload?.error ?? 'unknown'}`);
    }
    const data = Buffer.from(payload.base64 ?? '', 'base64');
    if (data.length !== payload.bytes) {
      throw channelError('ecpan-resource-invalid', '云空间资源读取结果不完整。');
    }
    return {
      data,
      mediaType: typeof payload.contentType === 'string' ? payload.contentType.split(';', 1)[0].trim() : null,
    };
  }

  /** Resolve and download one chat file to memory, bounded by `maxBytes`. */
  async downloadFile({
    chatId,
    isGroup,
    name,
    owner = null,
    code = null,
    fileId = null,
    maxBytes = 120 * 1024 * 1024,
    signal,
    timeoutMs = 120_000,
  } = {}) {
    if (typeof chatId !== 'string' || !chatId) throw new TypeError('Ecpan chatId is required');
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new TypeError('maxBytes must be positive');
    const signedUrl = await this.#resolveDownloadUrl({ chatId, isGroup, owner, code, fileId, signal });
    let response;
    try {
      response = await fetch(signedUrl, { signal, redirect: 'follow' });
    } catch (cause) {
      throw channelError('ecpan-file-transport', '云空间文件下载请求失败。', { cause });
    }
    if (!response.ok) {
      throw channelError('ecpan-file-http', `云空间文件下载失败：HTTP ${response.status}。`);
    }
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw channelError('ecpan-file-too-large', `云空间文件超过本地下载上限：${declared} 字节。`);
    }
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length > maxBytes) {
      throw channelError('ecpan-file-too-large', `云空间文件超过本地下载上限：${data.length} 字节。`);
    }
    return { data, name: typeof name === 'string' && name.trim() ? name.trim() : 'file' };
  }

  /** The group token needed by group file downloads, cached per group. */
  async groupToken(groupId, { signal } = {}) {
    const key = String(groupId);
    const cached = this.#groupTokens.get(key);
    if (cached) return cached;
    const detail = await this.#connection.callJs('chat', 'getGroupDetail', { groupId: key }, { signal });
    const token = typeof detail?.groupToken === 'string' && detail.groupToken ? detail.groupToken : null;
    if (!token) throw channelError('ecpan-group-token-missing', `无法读取群 ${key} 的访问凭据。`);
    this.#groupTokens.set(key, token);
    return token;
  }

  async #resolveDownloadUrl({ chatId, isGroup, owner, code, fileId, signal }) {
    const groupId = isGroup ? chatId.replace(/^g/, '') : null;
    const groupToken = isGroup ? await this.groupToken(groupId, { signal }) : null;
    const payload = await this.#connection.evaluate(`(async () => {
      const request = window.PCG?.common?.request;
      if (!request || typeof request.post !== 'function') return { ok: false, error: 'request-layer-unavailable' };
      const read = (name) => {
        try { return window.Cookies?.get?.(name) ?? null; } catch { return null; }
      };
      const withAuth = (base) => {
        const parts = [
          'uid=' + encodeURIComponent(read('userId') ?? ''),
          'ts=' + encodeURIComponent(read('timeStamp') ?? ''),
          'token=' + encodeURIComponent(read('token') ?? ''),
        ];
        return String(base) + (String(base).includes('?') ? '&' : '?') + parts.join('&');
      };
      try {
        const isGroup = ${JSON.stringify(isGroup === true)};
        let value;
        if (isGroup) {
          value = await request.post('/webaace/GroupSpace/getDownUrl', {
            groupId: ${JSON.stringify(groupId)},
            groupToken: ${JSON.stringify(groupToken)},
            fileId: ${JSON.stringify(fileId)},
          });
        } else {
          value = await request.post('/webaace/FileOptCenter/getCopyDownUrl', {
            fromUid: ${JSON.stringify(owner)},
            fileCode: ${JSON.stringify(code)},
          });
        }
        const base = value?.data?.url ?? value?.url ?? '';
        if (!base) return { ok: false, error: 'empty-url', retcode: value?.retcode ?? null };
        return { ok: true, url: withAuth(base) };
      } catch (error) {
        return { ok: false, error: 'request-rejected', retcode: error?.retcode ?? null, errmsg: error?.errmsg ?? null };
      }
    })()`, { signal, timeoutMs: 30_000 });
    if (!payload?.ok) {
      const reason = payload?.errmsg ?? payload?.error ?? 'unknown';
      throw channelError('ecpan-file-url-failed', `云空间文件下载地址获取失败：${reason}`);
    }
    return payload.url;
  }

  /**
   * Resolve one uid to its directory profile.
   *
   * The directory cannot be searched by name, but a single uid lookup returns
   * the display name and mobile number, which is what the allowlist UI shows.
   */
  async userInfo(uid, { signal, timeoutMs = 15_000 } = {}) {
    const value = await this.#connection.evaluate(`(async () => {
      const request = window.PCG?.common?.request;
      if (!request || typeof request.post !== 'function') return null;
      const orgId = (() => {
        try {
          const fromCookie = window.Cookies?.get?.('orgId');
          if (fromCookie) return String(fromCookie);
        } catch {}
        const match = String(location.href).match(/[?&]orgid=(\\d+)/i);
        return match ? match[1] : '';
      })();
      try {
        const res = await request.post('/webaace/Contacts/getUserInfoAndUpperDept', {
          orgId,
          queryUid: ${JSON.stringify(String(uid))},
        });
        const user = res?.data?.users?.[0] ?? null;
        return user ? { uid: user.uid ?? null, name: user.name ?? null, mobile: user.mobile ?? null } : null;
      } catch {
        return null;
      }
    })()`, { signal, timeoutMs });
    return value && typeof value === 'object' ? value : null;
  }

  /** Search groups by name. Group allowlists name groups, not people. */
  async searchGroups(keyword, { signal, timeoutMs = 15_000 } = {}) {
    const value = String(keyword ?? '').trim();
    if (!value) return { groups: [], hasMore: false };
    const result = await this.#connection.evaluate(`(async () => {
      const sdk = window.PCG?.common?.JSSDK;
      if (!sdk || typeof sdk.call !== 'function') return { ok: false, error: 'JSSDK 不可用' };
      const orgId = (() => {
        try {
          const fromCookie = window.Cookies?.get?.('orgId');
          if (fromCookie) return String(fromCookie);
        } catch {}
        const match = String(location.href).match(/[?&]orgid=(\\d+)/i);
        return match ? match[1] : '';
      })();
      try {
        const res = await sdk.call('search', 'searchContent', {
          orgId,
          keyword: ${JSON.stringify(value)},
        });
        const data = res?.data ?? res ?? {};
        const bucket = data?.groups ?? {};
        const list = Array.isArray(bucket.data) ? bucket.data : [];
        return {
          ok: true,
          hasMore: bucket.hasMore === true,
          groups: list.map((group) => ({
            groupId: group?.groupId != null ? String(group.groupId) : null,
            name: group?.groupName ?? group?.name ?? null,
            memberCount: group?.allMemberCount ?? null,
          })),
        };
      } catch (error) {
        return { ok: false, error: String(error?.errMsg ?? error?.message ?? error) };
      }
    })()`, { signal, timeoutMs });
    if (!result?.ok) throw channelError('ecpan-group-search-failed', `云空间群搜索失败：${result?.error ?? 'unknown'}`);
    return { groups: Array.isArray(result.groups) ? result.groups : [], hasMore: result.hasMore === true };
  }

  /** Read one group's display name. */
  async groupInfo(groupId, { signal, timeoutMs = 15_000 } = {}) {
    const value = String(groupId ?? '').trim();
    if (!value) return null;
    const result = await this.#connection.evaluate(`(async () => {
      const sdk = window.PCG?.common?.JSSDK;
      if (!sdk || typeof sdk.call !== 'function') return null;
      try {
        const res = await sdk.call('chat', 'getGroupDetail', { groupId: ${JSON.stringify(value)} });
        const data = res?.data ?? res ?? {};
        const name = data?.groupName ?? data?.name ?? null;
        return name ? { groupId: ${JSON.stringify(value)}, name: String(name) } : null;
      } catch {
        return null;
      }
    })()`, { signal, timeoutMs });
    return result && result.name ? result : null;
  }

  /**
   * Search the directory by name, mobile or pinyin.
   *
   * The client's search module returns users in `users.data`. Fuzzy queries only
   * return the first screen (about six) with `hasMore: true`, and no working
   * paging parameter has been found, so exact names or full mobiles work best.
   */
  async searchUsers(keyword, { signal, timeoutMs = 15_000 } = {}) {
    const value = String(keyword ?? '').trim();
    if (!value) return { users: [], hasMore: false };
    const result = await this.#connection.evaluate(`(async () => {
      const sdk = window.PCG?.common?.JSSDK;
      if (!sdk || typeof sdk.call !== 'function') return { ok: false, error: 'JSSDK 不可用' };
      const orgId = (() => {
        try {
          const fromCookie = window.Cookies?.get?.('orgId');
          if (fromCookie) return String(fromCookie);
        } catch {}
        const match = String(location.href).match(/[?&]orgid=(\\d+)/i);
        return match ? match[1] : '';
      })();
      try {
        const res = await sdk.call('search', 'searchContent', {
          orgId,
          keyword: ${JSON.stringify(value)},
        });
        const data = res?.data ?? res ?? {};
        const bucket = data?.users;
        const list = Array.isArray(bucket) ? bucket : bucket?.data;
        if (!Array.isArray(list) || typeof bucket?.hasMore !== 'boolean') {
          throw new TypeError('Invalid user search response');
        }
        return {
          ok: true,
          hasMore: bucket.hasMore,
          users: Array.from(list, (user) => ({
            uid: user?.uid ?? null,
            name: user?.name ?? null,
            mobile: user?.mobile ?? null,
            deptName: user?.deptName ?? null,
            deptAllPath: user?.deptAllPath ?? null,
            title: user?.title ?? null,
          })),
        };
      } catch (error) {
        return { ok: false, error: String(error?.errMsg ?? error?.message ?? error) };
      }
    })()`, { signal, timeoutMs });
    if (!result?.ok) throw channelError('ecpan-search-failed', `云空间通讯录搜索失败：${result?.error ?? 'unknown'}`);
    if (!Array.isArray(result.users) || typeof result.hasMore !== 'boolean') {
      throw channelError('ecpan-search-failed', '云空间通讯录搜索返回了无效的用户列表或分页元数据。');
    }
    return { users: result.users, hasMore: result.hasMore };
  }

  async findSession(chatId, options = {}) {
    if (typeof chatId !== 'string' || !chatId.trim()) throw new TypeError('Ecpan chatId is required');
    const sessions = await this.getSessionList(options);
    const matches = sessions.filter((session) => session.chatId === chatId);
    if (matches.length !== 1) {
      throw channelError('ecpan-session-not-found', `云空间会话 ${chatId} 不存在或不唯一。`);
    }
    return matches[0];
  }

  async onMessage(listener) {
    if (typeof listener !== 'function') throw new TypeError('Ecpan message listener must be a function');
    this.#assertOpen();
    this.#listeners.add(listener);
    if (!this.#bindingInstalled) await this.#installMessageBinding();
    return () => this.#listeners.delete(listener);
  }

  async sendText({
    chatId,
    text,
    name,
    allowNewSession = false,
    signal,
    timeoutMs = 20_000,
  } = {}) {
    this.#assertOpen();
    if (typeof text !== 'string' || !text.trim()) throw new TypeError('Ecpan text must be non-empty');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 60_000) {
      throw new TypeError('Ecpan send timeout must be between 1000 and 60000ms');
    }
    let session;
    try {
      session = await this.findSession(chatId, { signal });
    } catch (error) {
      const contactName = typeof name === 'string' && name.trim().length > 0 && name.trim().length <= 80
        ? name.trim() : null;
      const directChat = typeof chatId === 'string' && /^u[A-Za-z0-9._:@-]{1,127}$/.test(chatId);
      if (error?.code !== 'ecpan-session-not-found' || allowNewSession !== true || !contactName || !directChat) {
        throw error;
      }
      // GLOBAL_SEND_MSG creates a first-contact native session. This is an
      // explicit per-target opt-in, never a fallback for other lookup failures.
      session = { chatId, chatName: contactName, isGroupChat: false };
    }
    if (session.disabled === true || session.hasGag === true) {
      throw channelError('ecpan-session-disabled', `云空间会话 ${session.chatName} 当前禁止发送消息。`);
    }
    const handlerCount = await this.#connection.evaluate(`(() => {
      const handlers = window.PCG?.common?.customEvent?.__handlerMap?.GLOBAL_SEND_MSG;
      return Array.isArray(handlers) ? handlers.length : 0;
    })()`, { signal });
    if (handlerCount !== 1) {
      throw channelError(
        'ecpan-send-handler-invalid',
        `云空间 GLOBAL_SEND_MSG 处理器数量为 ${handlerCount}，预期为 1；已阻止重复或无效发送。`,
      );
    }
    const startedAt = Date.now();
    let callback;
    try {
      callback = await this.#connection.evaluate(`(async () => {
      const custom = window.PCG?.common?.customEvent;
      const payload = {
        id: ${JSON.stringify(chatId)},
        chatId: ${JSON.stringify(chatId)},
        name: ${JSON.stringify(session.chatName)},
        isGroup: ${JSON.stringify(session.isGroupChat === true)},
        msgType: 1,
        needFeedBack: 0,
        isBida: 0,
        noCount: true,
        message: {
          type: 1,
          userName: ${JSON.stringify(this.#identity.userName)},
          message: ${JSON.stringify(text)},
          extdata: '{}',
        },
      };
      return await new Promise((resolve) => {
        let settled = false;
        const timer = setTimeout(() => finish({ type: 'timeout' }), ${JSON.stringify(timeoutMs - 1_000)});
        const finish = (result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(result);
        };
        payload.sendSuccessCallback = (message) => finish({
          type: 'success',
          localMessage: (${localMessageSnapshot.toString()})(message),
        });
        payload.sendFailCallback = (error, message) => finish({
          type: 'failure',
          error: error?.errMsg ?? error?.message ?? String(error),
          localMessage: (${localMessageSnapshot.toString()})(message),
        });
        try {
          custom.dispatch('GLOBAL_SEND_MSG', payload);
        } catch (error) {
          finish({ type: 'dispatch-error', error: String(error) });
        }
      });
    })()`, { signal, timeoutMs });
    } catch (error) {
      throw unconfirmedSendError(error, callback);
    }
    const seqId = callback?.localMessage?.message?.seqId;
    let matched = null;
    const maxAttempts = callback?.type === 'success' || callback?.type === 'timeout' ? 10 : 1;
    for (let attempt = 0; attempt < maxAttempts && !matched; attempt += 1) {
      try {
        signal?.throwIfAborted();
      } catch (error) {
        throw unconfirmedSendError(error, callback);
      }
      let history;
      try {
        history = await this.getMessageList({
          chatId,
          lastMsgId: 0,
          count: 15,
          reqId: Date.now(),
          forward: false,
          signal,
        });
      } catch (error) {
        throw unconfirmedSendError(error, callback);
      }
      matched = history.msgList.find((message) => isConfirmedEcpanOutbound(message, {
        chatId,
        senderId: this.#identity.userId,
        text,
        seqId,
        notBefore: startedAt,
        allowTimeFallback: callback?.type !== 'failure',
      })) ?? null;
      if (matched) break;
      try {
        if (attempt < maxAttempts - 1) await delay(500, undefined, { signal });
      } catch (error) {
        throw unconfirmedSendError(error, callback);
      }
    }
    if (!matched) {
      const error = channelError(
        callback?.type === 'failure' ? 'ecpan-send-failed' : 'ecpan-send-unconfirmed',
        `云空间消息发送结果未确认：${callback?.error ?? callback?.type ?? 'unknown'}；不会自动重发。`,
      );
      error.callback = callback;
      error.uncertain = error.code === 'ecpan-send-unconfirmed';
      throw error;
    }
    return {
      messageId: matched.msgId,
      providerMessageIds: [matched.msgId],
      verifiedInHistory: true,
      callback,
      message: matched,
    };
  }

  /** Session/send-handler preconditions shared by every outbound message. */
  async #assertSendable(chatId, signal) {
    const session = await this.findSession(chatId, { signal });
    if (session.disabled === true || session.hasGag === true) {
      throw channelError('ecpan-session-disabled', `云空间会话 ${session.chatName} 当前禁止发送消息。`);
    }
    const handlerCount = await this.#connection.evaluate(`(() => {
      const handlers = window.PCG?.common?.customEvent?.__handlerMap?.GLOBAL_SEND_MSG;
      return Array.isArray(handlers) ? handlers.length : 0;
    })()`, { signal });
    if (handlerCount !== 1) {
      throw channelError(
        'ecpan-send-handler-invalid',
        `云空间 GLOBAL_SEND_MSG 处理器数量为 ${handlerCount}，预期为 1；已阻止重复或无效发送。`,
      );
    }
    return session;
  }

  async #nextSeqId(signal) {
    const value = await this.#connection.evaluate(`(async () => {
      const sdk = window.PCG?.common?.JSSDK;
      if (!sdk || typeof sdk.call !== 'function') throw new Error('JSSDK.call 不可用');
      const result = await sdk.call('chat', 'getSeqId', {});
      return result?.seqId === undefined || result?.seqId === null ? null : String(result.seqId);
    })()`, { signal, timeoutMs: 15_000 });
    if (typeof value !== 'string' || !value) {
      throw channelError('ecpan-seq-unavailable', '云空间未返回可用的消息序号。');
    }
    return value;
  }

  /** Pixel size and preview data for a local picture, via the native bridge. */
  async imageInfo(filePath, { signal } = {}) {
    const info = await this.#connection.evaluate(`(async () => {
      const sdk = window.PCG?.common?.JSSDK;
      try {
        const result = await sdk.call('system', 'getImageData', { path: ${JSON.stringify(filePath)} });
        if (!result?.success || !result.fileInfo) return { ok: false };
        return {
          ok: true,
          width: Number(result.fileInfo.width) || null,
          height: Number(result.fileInfo.height) || null,
          thumbData: typeof result.fileInfo.thumbData === 'string' ? result.fileInfo.thumbData : null,
        };
      } catch (error) {
        return { ok: false, error: String(error) };
      }
    })()`, { signal, timeoutMs: 20_000 });
    if (!info?.ok) return null;
    return { width: info.width, height: info.height, thumbData: info.thumbData };
  }

  /**
   * Send one local picture as a native picture message.
   *
   * The native bridge uploads the file and returns a hosted URL; the resulting
   * message is then dispatched through the same `GLOBAL_SEND_MSG` path text
   * uses, so callbacks and history confirmation behave identically.
   */
  async sendImage({
    chatId,
    filePath,
    fileName,
    size,
    signal,
    timeoutMs = 60_000,
  } = {}) {
    this.#assertOpen();
    if (typeof filePath !== 'string' || !filePath) throw new TypeError('Ecpan image path is required');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 120_000) {
      throw new TypeError('Ecpan image timeout must be between 1000 and 120000ms');
    }
    const session = await this.#assertSendable(chatId, signal);
    const info = await this.imageInfo(filePath, { signal });
    const uploaded = await this.#connection.evaluate(`(async () => {
      const sdk = window.PCG?.common?.JSSDK;
      try {
        const result = await sdk.call('system', 'uploadImageFile', { path: ${JSON.stringify(filePath)} });
        if (!result?.success) return { ok: false, error: 'upload-rejected' };
        const fileUrl = result.fileInfo?.fileUrl ?? result.fileUrl ?? null;
        if (typeof fileUrl !== 'string' || !fileUrl) return { ok: false, error: 'no-file-url' };
        return { ok: true, fileUrl };
      } catch (error) {
        return { ok: false, error: String(error) };
      }
    })()`, { signal, timeoutMs });
    if (!uploaded?.ok) {
      const error = channelError('ecpan-image-upload-failed', `云空间图片上传失败：${uploaded?.error ?? 'unknown'}`);
      error.uncertain = false;
      throw error;
    }
    const seqId = await this.#nextSeqId(signal);
    const name = typeof fileName === 'string' && fileName.trim() ? fileName.trim() : 'image.png';
    const payload = {
      id: chatId,
      chatId,
      name: session.chatName,
      isGroup: session.isGroupChat === true,
      msgType: 1,
      needFeedBack: false,
      isBida: false,
      noCount: true,
      message: {
        seqId,
        type: 2,
        userName: this.#identity.userName,
        fakeMessage: info?.thumbData ?? '',
        message: uploaded.fileUrl,
        extdata: JSON.stringify({
          fileName: name,
          size: Number.isSafeInteger(size) && size >= 0 ? size : undefined,
          width: info?.width ?? undefined,
          height: info?.height ?? undefined,
          isOrigin: true,
          isGif: /\.gif$/i.test(name),
          downloadUrl: uploaded.fileUrl,
        }),
      },
    };
    return this.#dispatchAndConfirm({
      chatId,
      session,
      payload,
      signal,
      timeoutMs,
      confirm: (message) => message.fromUserId === this.#identity.userId
        && message.msgState === 1
        && Number(message.message?.type) === 2
        && (message.message?.message === uploaded.fileUrl
          || parseExtdataForConfirm(message.message?.extdata).downloadUrl === uploaded.fileUrl),
      historyCount: 20,
    });
  }

  /**
   * Send one local file as a native file message.
   *
   * The client's own `filetrans/addFileToChat` performs the upload and posts the
   * message, so there is no callback to await; the result is confirmed from the
   * chat history by file name and sender.
   */
  async sendFile({
    chatId,
    filePath,
    fileName,
    mimeType,
    size,
    signal,
    timeoutMs = 90_000,
  } = {}) {
    this.#assertOpen();
    if (typeof filePath !== 'string' || !filePath) throw new TypeError('Ecpan file path is required');
    const name = typeof fileName === 'string' && fileName.trim() ? fileName.trim() : null;
    if (!name) throw new TypeError('Ecpan file name is required');
    const session = await this.#assertSendable(chatId, signal);
    const startedAt = Date.now();
    const seqId = await this.#nextSeqId(signal);
    // A large upload can outlast a fixed 15 second window, which made delivered
    // files look unconfirmed. Budget ~6s per megabyte on top of the floor.
    const megabytes = Math.max(0, Number(size) || 0) / (1024 * 1024);
    const confirmAttempts = Math.min(120, Math.max(20, 20 + Math.ceil(megabytes) * 8));
    // The native bridge parses customData as a JSON string and only posts the
    // message when `isChat` and `needNotify` are both true; an object value is
    // silently reduced to `{}`, which uploads the file but sends nothing.
    const customData = JSON.stringify({
      isChat: true,
      needNotify: true,
      isCloudDrive: false,
      isGroupSpace: session.isGroupChat === true,
      chatId,
      userName: this.#identity.userName,
      userId: this.#identity.userId,
      seqId,
      dirId: 0,
    });
    const outcome = await this.#connection.evaluate(`(async () => {
      const sdk = window.PCG?.common?.JSSDK;
      try {
        const value = await sdk.call('filetrans', 'addFileToChat', {
          chatId: ${JSON.stringify(chatId)},
          seqId: ${JSON.stringify(seqId)},
          customData: ${JSON.stringify(customData)},
          fileInfo: {
            path: ${JSON.stringify(filePath)},
            name: ${JSON.stringify(name)},
            mimeType: ${JSON.stringify(typeof mimeType === 'string' && mimeType ? mimeType : 'application/octet-stream')},
            totalSize: ${JSON.stringify(Number.isSafeInteger(size) && size >= 0 ? size : 0)},
            isFolder: false,
          },
          dirId: 0,
        });
        return { ok: true, value: value && typeof value === 'object' ? { success: value.success ?? null } : null };
      } catch (error) {
        return { ok: false, error: String(error) };
      }
    })()`, { signal, timeoutMs });
    if (!outcome?.ok) {
      const error = channelError('ecpan-file-send-failed', `云空间文件发送失败：${outcome?.error ?? 'unknown'}`);
      error.uncertain = false;
      throw error;
    }
    let matched = null;
    for (let attempt = 0; attempt < confirmAttempts && !matched; attempt += 1) {
      let history;
      try {
        signal?.throwIfAborted();
        history = await this.getMessageList({
          chatId,
          lastMsgId: 0,
          count: 20,
          reqId: Date.now(),
          forward: false,
          signal,
        });
      } catch (error) {
        throw unconfirmedSendError(error, { type: 'file', seqId });
      }
      matched = history.msgList.find((message) => {
        if (message.fromUserId !== this.#identity.userId || message.msgState !== 1) return false;
        if (Number(message.message?.type) !== 43) return false;
        const extdata = parseExtdataForConfirm(message.message?.extdata);
        if (extdata.fileName !== name) return false;
        const sendTime = Number(message.sendTime);
        return Number.isSafeInteger(sendTime) ? sendTime >= startedAt - 1_000 : true;
      }) ?? null;
      if (matched) break;
      if (attempt < confirmAttempts - 1) {
        try {
          await delay(750, undefined, { signal });
        } catch (error) {
          throw unconfirmedSendError(error, { type: 'file', seqId });
        }
      }
    }
    if (!matched) {
      const error = channelError(
        'ecpan-send-unconfirmed',
        '云空间文件发送结果未确认，请核对聊天历史，不要自动重试。',
      );
      error.callback = { type: 'file', seqId };
      error.uncertain = true;
      throw error;
    }
    return {
      messageId: matched.msgId,
      providerMessageIds: [matched.msgId],
      verifiedInHistory: true,
      callback: { type: 'file', seqId },
      message: matched,
    };
  }

  /** Dispatch one prepared message and confirm it from the chat history. */
  async #dispatchAndConfirm({
    chatId,
    session,
    payload,
    signal,
    timeoutMs,
    confirm,
    historyCount = 15,
  }) {
    const startedAt = Date.now();
    let callback;
    try {
      callback = await this.#connection.evaluate(`(async () => {
        const custom = window.PCG?.common?.customEvent;
        const payload = ${JSON.stringify(payload)};
        return await new Promise((resolve) => {
          let settled = false;
          const timer = setTimeout(() => finish({ type: 'timeout' }), ${JSON.stringify(timeoutMs - 1_000)});
          const finish = (result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(result);
          };
          payload.sendSuccessCallback = (message) => finish({
            type: 'success',
            localMessage: (${localMessageSnapshot.toString()})(message),
          });
          payload.sendFailCallback = (error, message) => finish({
            type: 'failure',
            error: error?.errMsg ?? error?.message ?? String(error),
            localMessage: (${localMessageSnapshot.toString()})(message),
          });
          try {
            custom.dispatch('GLOBAL_SEND_MSG', payload);
          } catch (error) {
            finish({ type: 'dispatch-error', error: String(error) });
          }
        });
      })()`, { signal, timeoutMs });
    } catch (error) {
      throw unconfirmedSendError(error, callback);
    }
    const maxAttempts = callback?.type === 'success' || callback?.type === 'timeout' ? 10 : 1;
    let matched = null;
    for (let attempt = 0; attempt < maxAttempts && !matched; attempt += 1) {
      try {
        signal?.throwIfAborted();
      } catch (error) {
        throw unconfirmedSendError(error, callback);
      }
      let history;
      try {
        history = await this.getMessageList({
          chatId,
          lastMsgId: 0,
          count: historyCount,
          reqId: Date.now(),
          forward: false,
          signal,
        });
      } catch (error) {
        throw unconfirmedSendError(error, callback);
      }
      matched = history.msgList.find((message) => {
        const sendTime = Number(message.sendTime);
        if (Number.isSafeInteger(sendTime) && sendTime < startedAt - 1_000) return false;
        if (message.chatId !== chatId || message.fromUserId !== this.#identity.userId
          || message.msgState !== 1) return false;
        // A sequence id is a correlation hint, never proof of publication by
        // itself: sender, state, message type and uploaded URL must all match.
        return confirm(message, callback);
      }) ?? null;
      if (matched) break;
      try {
        if (attempt < maxAttempts - 1) await delay(500, undefined, { signal });
      } catch (error) {
        throw unconfirmedSendError(error, callback);
      }
    }
    if (!matched) {
      const error = channelError(
        callback?.type === 'failure' ? 'ecpan-send-failed' : 'ecpan-send-unconfirmed',
        `云空间消息发送结果未确认：${callback?.error ?? callback?.type ?? 'unknown'}；不会自动重发。`,
      );
      error.callback = callback;
      error.uncertain = error.code === 'ecpan-send-unconfirmed';
      throw error;
    }
    return {
      messageId: matched.msgId,
      providerMessageIds: [matched.msgId],
      verifiedInHistory: true,
      callback,
      message: matched,
    };
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#listeners.clear();
    if (this.#bindingInstalled) {
      // Release the page slot and the CDP binding independently: a failing
      // evaluate (page gone, CDP hiccup) must not leave a live binding behind.
      try {
        const released = await this.#connection.evaluate(`(() => {
          const current = window.${this.#globalKey};
          if (!current) return 'absent';
          if (current.owner !== ${JSON.stringify(this.#pageToken)}) return 'foreign';
          if (current?.bus && current?.handler) {
            try { current.bus.off(current.event, current.handler); } catch {}
          }
          delete window.${this.#globalKey};
          return 'released';
        })()`);
        if (released === 'foreign') {
          // A newer instance took this slot over; deleting it would silently
          // deafen the live channel, so only the binding above is released.
          this.#logger.warn?.('[dsh-ecpan] skipped a page subscription owned by another channel instance');
        }
      } catch (error) {
        this.#logger.warn?.(`[dsh-ecpan] failed to remove page subscription: ${error.message}`);
      }
      try {
        await this.#connection.request('Runtime.removeBinding', { name: this.#binding });
      } catch (error) {
        this.#logger.warn?.(`[dsh-ecpan] failed to remove CDP binding: ${error.message}`);
      }
    }
    this.#offBindingEvent?.();
    this.#offBindingEvent = null;
    this.#bindingInstalled = false;
    this.#connection.close();
  }

  #assertOpen() {
    if (this.#closed) throw channelError('ecpan-channel-closed', '云空间渠道已关闭。');
  }

  async #installMessageBinding() {
    this.#offBindingEvent = this.#connection.on('Runtime.bindingCalled', (params) => {
      if (params.name !== this.#binding) return;
      try {
        let detail = JSON.parse(params.payload);
        if (typeof detail === 'string') {
          try { detail = JSON.parse(detail); } catch { /* keep the original string */ }
        }
        for (const listener of this.#listeners) {
          try {
            const result = listener(detail);
            result?.catch?.((error) => this.#logger.error?.('[dsh-ecpan] message listener failed:', error));
          } catch (error) {
            this.#logger.error?.('[dsh-ecpan] message listener failed:', error);
          }
        }
      } catch (error) {
        this.#logger.error?.('[dsh-ecpan] invalid incoming message payload:', error);
      }
    });
    await this.#connection.request('Runtime.addBinding', { name: this.#binding });
    try {
      const installed = await this.#connection.evaluate(`(() => {
        const sdk = window.PCG?.common?.JSSDK;
        if (!sdk || typeof sdk.on !== 'function') throw new Error('JSSDK.on 不可用');
        const previous = window.${this.#globalKey};
        // A newer instance (started later, e.g. a reloaded module) owns this
        // slot already; a stale fiber must not steal it back.
        if (previous && Number.isFinite(previous.startedAt) && previous.startedAt > ${this.#pageStartedAt}) {
          return 'superseded';
        }
        if (previous?.bus && previous?.handler) {
          try { previous.bus.off(previous.event, previous.handler); } catch {}
        }
        const event = 'chat.message.receivenewmsg';
        const handler = (incoming) => {
          // The binding may already be gone (close removed it while the page
          // handler survived a failed evaluate). Never throw out of an SDK
          // dispatch: that would break every other listener of the same event.
          const bridge = window.${this.#binding};
          if (typeof bridge !== 'function') return;
          const detail = incoming && typeof incoming === 'object' && 'detail' in incoming
            ? incoming.detail
            : incoming;
          try {
            bridge(JSON.stringify(detail ?? null));
          } catch (error) {
            try { bridge(JSON.stringify({ serializationError: String(error) })); } catch {}
          }
        };
        sdk.on(event, handler);
        window.${this.#globalKey} = {
          bus: sdk,
          event,
          handler,
          owner: ${JSON.stringify(this.#pageToken)},
          startedAt: ${this.#pageStartedAt},
        };
        return 'installed';
      })()`);
      this.#bindingInstalled = true;
      if (installed === 'superseded') {
        this.#logger.warn?.('[dsh-ecpan] a newer channel instance owns the page subscription; this one stays passive');
      }
    } catch (error) {
      this.#offBindingEvent?.();
      this.#offBindingEvent = null;
      await this.#connection.request('Runtime.removeBinding', { name: this.#binding }).catch(() => undefined);
      throw error;
    }
  }
}
