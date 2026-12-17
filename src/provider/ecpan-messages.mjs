function cleanString(value) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (Number.isSafeInteger(value)) return String(value);
  return null;
}

function providerMessageType(value) {
  if (Number.isSafeInteger(value)) return value;
  return cleanString(value);
}

function parseExtdata(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Progress notices an automated assistant posts while it works.
 *
 * They carry no request for DSH, so handing them to the model produces a
 * reply the peer then reads as a new instruction — an endless exchange.
 * Matching is a literal prefix of the client's own wording; a human who types
 * the same opening line is extremely unlikely, and the filter can be turned
 * off with `ECPAN_REPLY_TO_PROGRESS=1`.
 */
const PROGRESS_NOTICE_PREFIXES = Object.freeze([
  '▶ 收到指令，推理中',
  '⏹ 收到新指令，正在停止上一个任务',
]);

export function isEcpanProgressNotice(text) {
  if (process.env.ECPAN_REPLY_TO_PROGRESS === '1') return false;
  if (typeof text !== 'string') return false;
  const value = text.trim();
  if (!value) return false;
  return PROGRESS_NOTICE_PREFIXES.some((prefix) => value.startsWith(prefix));
}

function mentionedUserIds(extdata) {
  const values = Array.isArray(extdata?.atList) ? extdata.atList : [];
  return new Set(values.flatMap((entry) => {
    if (entry && typeof entry === 'object') {
      return [cleanString(entry.userId), cleanString(entry.uid), cleanString(entry.id)].filter(Boolean);
    }
    const id = cleanString(entry);
    return id ? [id] : [];
  }));
}

function providerId(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readQuoteMetadata(extdata, currentUserId) {
  const reply = extdata?.reply;
  if (reply === null || reply === undefined || reply === false) {
    return { quoteStatus: 'none', quoteTargetId: null, quoteSenderUserId: null };
  }
  // Only provider IDs establish who wrote the quoted message. Display names and
  // quoted content are presentation text and must never decide memo eligibility.
  const quoteTargetId = providerId(reply?.replyMsgId);
  const quoteSenderUserId = providerId(reply?.uid);
  const identityId = providerId(currentUserId);
  const quoteStatus = quoteTargetId && quoteSenderUserId && identityId
    ? (quoteSenderUserId === identityId ? 'self' : 'other')
    : 'unknown';
  return { quoteStatus, quoteTargetId, quoteSenderUserId };
}

export function normalizeEcpanMessage(raw, {
  currentUserId,
  currentUserName,
  session = null,
  media = null,
} = {}) {
  const chatId = cleanString(raw?.chatId);
  const messageId = cleanString(raw?.msgId) ?? cleanString(raw?.message?.seqId);
  const nested = raw?.message && typeof raw.message === 'object' ? raw.message : {};
  const senderId = cleanString(raw?.fromUserId) ?? cleanString(raw?.senderId);
  if (!chatId || !messageId || !senderId) return null;
  const ownUserId = cleanString(currentUserId);
  const ownUserName = cleanString(currentUserName);
  const isGroup = typeof session?.isGroupChat === 'boolean'
    ? session.isGroupChat
    : chatId.startsWith('g');
  const kind = isGroup ? 'group' : 'direct';
  const extdata = parseExtdata(nested.extdata);
  const mentioned = ownUserId && mentionedUserIds(extdata).has(ownUserId);
  let content = typeof nested.message === 'string' ? nested.message : '';
  const originalContent = content;
  const nameMention = ownUserName && content.startsWith(`@${ownUserName}`);
  // Cloud Space has been observed sending atAll as a boolean, but treat the
  // usual truthy encodings the same way rather than dropping an @所有人 mention.
  const atAll = extdata.atAll === true || extdata.atAll === 1 || extdata.atAll === 'true';
  const addressed = kind === 'direct' || atAll || Boolean(mentioned) || Boolean(nameMention);
  const mentionKind = kind === 'direct'
    ? 'direct'
    : mentioned
      ? 'user'
      : nameMention
        ? 'name'
        : atAll
          ? 'all'
          : 'none';
  if (kind === 'group' && nameMention) {
    content = content.slice(ownUserName.length + 1).trimStart();
  }
  const sendTime = Number(raw.sendTime);
  const senderName = cleanString(raw.fromUserName) ?? cleanString(nested.userName);
  const senderAlternateId = cleanString(raw.senderId);
  // Pictures and files arrive as their own message types; a channel that can
  // download them attaches a lazy source so the bytes are fetched only when the
  // bridge actually needs them.
  const image = media?.image?.(raw, { session }) ?? null;
  const file = media?.file?.(raw, { session }) ?? null;
  const images = image ? [image] : [];
  const files = file ? [file] : [];
  const mediaOnly = images.length > 0 || files.length > 0;
  const quote = readQuoteMetadata(extdata, ownUserId);
  const memoEligible = kind === 'direct'
    || mentionKind === 'user' || mentionKind === 'name' || mentionKind === 'all'
    || quote.quoteStatus === 'self' || quote.quoteStatus === 'unknown';
  return {
    messageId,
    providerMessageId: cleanString(raw?.msgId),
    providerSeqId: cleanString(nested.seqId),
    providerMessageType: providerMessageType(nested.type),
    senderId,
    ...(senderAlternateId && senderAlternateId !== senderId ? { senderAlternateId } : {}),
    senderIsBot: ownUserId !== null && senderId === ownUserId,
    ...(senderName ? { senderName } : {}),
    kind,
    conversationId: chatId,
    ...(cleanString(session?.chatName) ? { chatName: cleanString(session.chatName) } : {}),
    groupId: isGroup ? chatId : null,
    groupName: isGroup ? cleanString(session?.chatName) : null,
    content,
    originalContent,
    plainText: !mediaOnly && nested.type === 1,
    images,
    files,
    addressed,
    mentionKind,
    todoCandidate: mentionKind === 'direct' || mentionKind === 'user' || mentionKind === 'name',
    memoEligible,
    ...quote,
    // Consumed by the runtime to mark the message seen without starting a turn.
    progressNotice: !mediaOnly && isEcpanProgressNotice(content),
    requiresMention: kind === 'group',
    replyTarget: { chatId },
    connectionTestTarget: { chatId },
    ...(Number.isSafeInteger(sendTime) && sendTime > 0 ? { sentAt: sendTime } : {}),
    contextSource: () => ({
      channel: 'ecpan',
      senderId,
      ...(senderName ? { senderName } : {}),
      chatId,
      chatType: kind,
    }),
  };
}

export function isConfirmedEcpanOutbound(message, {
  chatId,
  senderId,
  text,
  seqId,
  notBefore,
  allowTimeFallback = true,
} = {}) {
  if (!message || message.chatId !== chatId || message.fromUserId !== senderId
    || message.message?.message !== text || message.msgState !== 1) return false;
  if (typeof message.msgId !== 'string' || !message.msgId || message.msgId === '0'
    || message.msgId.startsWith('-')) return false;
  if (seqId !== undefined && seqId !== null) {
    return String(message.message?.seqId) === String(seqId);
  }
  if (allowTimeFallback !== true) return false;
  const sendTime = Number(message.sendTime);
  return Number.isSafeInteger(sendTime) && Number.isSafeInteger(notBefore)
    ? sendTime >= notBefore - 1_000
    : false;
}
