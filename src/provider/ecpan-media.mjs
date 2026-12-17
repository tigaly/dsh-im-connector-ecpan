const IMAGE_MEDIA_TYPES = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.bmp', 'image/bmp'],
]);
const DEFAULT_IMAGE_MEDIA_TYPE = 'image/png';
const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_FILE_BYTES = 120 * 1024 * 1024;
/**
 * Hosts whose media URLs the channel will fetch.
 *
 * Downloads follow URLs taken from message content, so only known Cloud Space
 * storage hosts are accepted; anything else is refused rather than fetched.
 * Deployments on another domain add theirs with ECPAN_MEDIA_HOSTS (comma
 * separated, suffix match, no wildcards).
 */
const DEFAULT_MEDIA_HOSTS = Object.freeze(['ecpan.cn', 'cmecloud.cn']);

export function ecpanMediaHosts(env = process.env) {
  const extra = typeof env.ECPAN_MEDIA_HOSTS === 'string'
    ? env.ECPAN_MEDIA_HOSTS.split(',').map((entry) => entry.trim().toLowerCase()).filter(Boolean)
    : [];
  const hosts = [];
  for (const host of [...DEFAULT_MEDIA_HOSTS, ...extra]) {
    const normalized = host.replace(/^\*?\./, '').replace(/^\.+|\.+$/g, '');
    if (normalized && /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(normalized) && !hosts.includes(normalized)) {
      hosts.push(normalized);
    }
  }
  return hosts;
}

export function isEcpanMediaHost(hostname, hosts = ecpanMediaHosts()) {
  const value = typeof hostname === 'string' ? hostname.toLowerCase().replace(/\.$/, '') : '';
  if (!value) return false;
  return hosts.some((host) => value === host || value.endsWith(`.${host}`));
}
export const ECPAN_MSG_TYPE = Object.freeze({
  TEXT: 1,
  IMAGE: 2,
  CARD_MESSAGE: 18,
  SERVICE: 20,
  JOIN_GROUP_INVITE: 36,
  NEW_SPACE: 43,
  MIXED_IMAGE: 44,
  SUPER_EXPRESSION_NEW: 12,
  SYSTEM: 3,
});

export function mediaTypeForName(name) {
  const value = typeof name === 'string' ? name.trim().toLowerCase() : '';
  const dot = value.lastIndexOf('.');
  if (dot < 0) return null;
  return IMAGE_MEDIA_TYPES.get(value.slice(dot)) ?? null;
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

function positiveInteger(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function httpUrl(value, hosts = ecpanMediaHosts()) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (!isEcpanMediaHost(url.hostname, hosts)) return null;
    return url.href;
  } catch {
    return null;
  }
}

/**
 * Describe one inbound image message.
 *
 * Cloud Space stores the picture URL in `message.message` and repeats it as
 * `extdata.downloadUrl`. The URL only resolves with the client's own cookies,
 * so the caller downloads it through the page rather than from Node.
 */
export function ecpanImageDescriptor(raw, { channel } = {}) {
  const message = raw?.message && typeof raw.message === 'object' ? raw.message : {};
  if (Number(message.type) !== ECPAN_MSG_TYPE.IMAGE) return null;
  const extdata = parseExtdata(message.extdata);
  const name = typeof extdata.fileName === 'string' && extdata.fileName.trim()
    ? extdata.fileName.trim()
    : 'image.png';
  const size = positiveInteger(extdata.size);
  const mediaType = mediaTypeForName(name) ?? DEFAULT_IMAGE_MEDIA_TYPE;
  const url = httpUrl(extdata.downloadUrl) ?? httpUrl(message.message) ?? httpUrl(raw?.localPath);
  if (!url) {
    return {
      name,
      mediaType,
      ...(size === null ? {} : { size }),
      unavailableReason: 'image-locator-missing',
    };
  }
  if (size !== null && size > MAX_INLINE_IMAGE_BYTES) {
    return { name, mediaType, size, unavailableReason: 'image-too-large' };
  }
  return {
    name,
    mediaType,
    ...(size === null ? {} : { size }),
    width: positiveInteger(extdata.width) ?? undefined,
    height: positiveInteger(extdata.height) ?? undefined,
    url,
    load: (options = {}) => {
      if (!channel || typeof channel.readPageResource !== 'function') {
        throw new Error('Cloud Space image download is unavailable');
      }
      return channel.readPageResource(url, { ...options, maxBytes: MAX_INLINE_IMAGE_BYTES });
    },
  };
}

/**
 * Describe one inbound file message.
 *
 * Single chats expose `extdata.userId` + `extdata.code`; group chats expose
 * `extdata.fileId` and need the group token, which the channel resolves lazily.
 */
export function ecpanFileDescriptor(raw, { channel, session } = {}) {
  const message = raw?.message && typeof raw.message === 'object' ? raw.message : {};
  const type = Number(message.type);
  if (type !== ECPAN_MSG_TYPE.NEW_SPACE) return null;
  const extdata = parseExtdata(message.extdata);
  const name = typeof extdata.fileName === 'string' && extdata.fileName.trim()
    ? extdata.fileName.trim()
    : typeof message.message === 'string' && message.message.trim()
      ? message.message.trim()
      : 'file';
  const size = positiveInteger(extdata.fileSize) ?? positiveInteger(extdata.size);
  const channelId = typeof raw?.chatId === 'string' ? raw.chatId : null;
  const isGroup = session?.isGroupChat === true || (channelId?.startsWith('g') ?? false);
  const owner = extdata.userId ?? extdata.fromUid;
  const code = extdata.code;
  const fileId = extdata.fileId;
  const usable = isGroup ? Boolean(channelId && fileId !== undefined && fileId !== null && String(fileId) !== '')
    : Boolean(owner && code);
  if (!usable) {
    return { name, ...(size === null ? {} : { size }), unavailableReason: 'file-locator-missing' };
  }
  if (size !== null && size > DEFAULT_MAX_FILE_BYTES) {
    return { name, size, unavailableReason: 'file-too-large' };
  }
  return {
    name,
    ...(size === null ? {} : { size }),
    load: (options = {}) => {
      if (!channel || typeof channel.downloadFile !== 'function') {
        throw new Error('Cloud Space file download is unavailable');
      }
      return channel.downloadFile({
        chatId: channelId,
        isGroup,
        name,
        size,
        owner: owner === undefined || owner === null ? null : String(owner),
        code: code === undefined || code === null ? null : String(code),
        fileId: fileId === undefined || fileId === null ? null : String(fileId),
        ...options,
        maxBytes: DEFAULT_MAX_FILE_BYTES,
      });
    },
  };
}

/**
 * Read the pixel size of a PNG/JPEG/GIF/WebP buffer without a decoder.
 *
 * The client exposes `system/getImageData`, which is preferred; this fallback
 * keeps image sending working when that bridge is unavailable.
 */
export function imageDimensions(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 16) return null;
  // PNG: signature, then IHDR width/height as big-endian 32-bit integers.
  if (buffer.readUInt32BE(0) === 0x89504e47 && buffer.length >= 24) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20), format: 'png' };
  }
  // GIF: logical screen descriptor, little-endian 16-bit.
  if (buffer.subarray(0, 6).toString('ascii') === 'GIF87a'
    || buffer.subarray(0, 6).toString('ascii') === 'GIF89a') {
    return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8), format: 'gif' };
  }
  // WebP: RIFF container with a VP8/VP8L/VP8X chunk.
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    const kind = buffer.subarray(12, 16).toString('ascii');
    if (kind === 'VP8 ' && buffer.length >= 30) {
      return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff, format: 'webp' };
    }
    if (kind === 'VP8L' && buffer.length >= 25) {
      const bits = buffer.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1, format: 'webp' };
    }
    if (kind === 'VP8X' && buffer.length >= 30) {
      const width = 1 + buffer.readUIntLE(24, 3);
      const height = 1 + buffer.readUIntLE(27, 3);
      return { width, height, format: 'webp' };
    }
    return null;
  }
  // JPEG: walk the segment chain until a start-of-frame marker.
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) { offset += 1; continue; }
      const marker = buffer[offset + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      const length = buffer.readUInt16BE(offset + 2);
      if (length < 2) return null;
      const isFrame = marker >= 0xc0 && marker <= 0xcf
        && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isFrame) {
        return {
          height: buffer.readUInt16BE(offset + 5),
          width: buffer.readUInt16BE(offset + 7),
          format: 'jpeg',
        };
      }
      offset += 2 + length;
    }
  }
  return null;
}

/** Bundle the two descriptor builders into the shape `normalizeEcpanMessage` expects. */
export function createEcpanMediaResolver({ channel } = {}) {
  return Object.freeze({
    image: (raw) => ecpanImageDescriptor(raw, { channel }),
    file: (raw, { session } = {}) => ecpanFileDescriptor(raw, { channel, session }),
  });
}

export const ECPAN_MEDIA_LIMITS = Object.freeze({
  maxInlineImageBytes: MAX_INLINE_IMAGE_BYTES,
  maxFileBytes: DEFAULT_MAX_FILE_BYTES,
});

export { parseExtdata as parseEcpanExtdata };
