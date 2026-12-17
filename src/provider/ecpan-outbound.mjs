import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

export const ECPAN_OUTBOUND_LIMITS = Object.freeze({
  maxAttachments: 8,
  maxImageBytes: 10 * 1024 * 1024,
  maxFileBytes: 120 * 1024 * 1024,
  maxTotalBytes: 240 * 1024 * 1024,
});

const IMAGE_TYPES = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
});
const FILE_MEDIA_TYPES = Object.freeze({
  '.txt': ['text/plain', 'application/octet-stream'],
  '.md': ['text/markdown', 'text/plain', 'application/octet-stream'],
  '.log': ['text/plain', 'application/octet-stream'],
  '.csv': ['text/csv', 'text/plain', 'application/octet-stream'],
  '.json': ['application/json', 'text/plain', 'application/octet-stream'],
  '.pdf': ['application/pdf', 'application/octet-stream'],
  '.doc': ['application/msword', 'application/octet-stream'],
  '.xls': ['application/vnd.ms-excel', 'application/octet-stream'],
  '.ppt': ['application/vnd.ms-powerpoint', 'application/octet-stream'],
  '.docx': ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/octet-stream'],
  '.xlsx': ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/octet-stream'],
  '.pptx': ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'application/octet-stream'],
  '.zip': ['application/zip', 'application/x-zip-compressed', 'application/octet-stream'],
  '.7z': ['application/x-7z-compressed', 'application/octet-stream'],
  '.rar': ['application/vnd.rar', 'application/x-rar-compressed', 'application/octet-stream'],
  ...Object.fromEntries(Object.entries(IMAGE_TYPES).map(([extension, type]) => [extension, [type, 'application/octet-stream']])),
});
const TEXT_EXTENSIONS = new Set(['.txt', '.md', '.log', '.csv', '.json']);
const OLE_EXTENSIONS = new Set(['.doc', '.xls', '.ppt']);
const OFFICE_OPEN_XML = Object.freeze({ '.docx': 'word/', '.xlsx': 'xl/', '.pptx': 'ppt/' });
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function outboundError(code, message) {
  const error = new Error(message);
  error.code = code;
  error.published = 'no';
  error.uncertain = false;
  return error;
}

function isInside(parent, candidate) {
  const path = relative(parent, candidate);
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
}

function pathKey(value) {
  const absolute = resolve(value);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

function samePath(left, right) {
  return pathKey(left) === pathKey(right);
}

function invalidPhysicalPath() {
  return outboundError(
    'ecpan-outbound-path-invalid',
    '云空间发送临时路径包含 junction、reparse point 或实际路径越界。',
  );
}

export function resolveEcpanOutboundDirectory(value = process.env.ECPAN_OUTBOUND_DIR) {
  const directory = value === undefined || value === null || value === ''
    ? join(tmpdir(), 'dsh-ecpan-outbound')
    : value;
  if (typeof directory !== 'string' || !isAbsolute(directory)) {
    throw outboundError('ecpan-outbound-unavailable', '云空间发送临时目录必须是可写的绝对路径。');
  }
  return resolve(directory);
}

async function inspectPhysicalComponent(path, type, create = false) {
  let stats;
  try {
    stats = await lstat(path);
  } catch (error) {
    if (error?.code !== 'ENOENT' || !create || type !== 'directory') throw error;
    await mkdir(path, { mode: 0o700 });
    stats = await lstat(path);
  }
  const validType = type === 'directory' ? stats.isDirectory() : stats.isFile();
  if (!validType || stats.isSymbolicLink()) throw invalidPhysicalPath();
  const physical = await realpath(path);
  if (!samePath(physical, path)) throw invalidPhysicalPath();
  return { stats, physical };
}

async function inspectPhysicalPath(path, type = 'directory', create = false) {
  const absolute = resolve(path);
  const volume = parse(absolute).root;
  await inspectPhysicalComponent(volume, 'directory');
  const components = relative(volume, absolute).split(sep).filter(Boolean);
  let current = volume;
  let result = null;
  for (const [index, component] of components.entries()) {
    current = join(current, component);
    result = await inspectPhysicalComponent(current, index === components.length - 1 ? type : 'directory', create);
  }
  return { path: absolute, ...result };
}

async function prepareOutboundDirectory(configuredDirectory) {
  const defaultDirectory = resolveEcpanOutboundDirectory('');
  const target = samePath(configuredDirectory, defaultDirectory)
    ? join(await realpath(tmpdir()), 'dsh-ecpan-outbound')
    : configuredDirectory;
  const resolved = await inspectPhysicalPath(target, 'directory', true);
  if (!samePath(resolved.physical, target)) throw invalidPhysicalPath();
  return resolved.physical;
}

async function withAttempt(configuredDirectory, operation, cleanup = rm) {
  if (typeof cleanup !== 'function') throw new TypeError('cleanup must be a function');
  let directory;
  let attemptDirectory;
  let resolvedAttempt;
  try {
    directory = await prepareOutboundDirectory(configuredDirectory);
    attemptDirectory = await mkdtemp(join(directory, 'attempt-'));
    resolvedAttempt = (await inspectPhysicalPath(attemptDirectory)).physical;
    if (!isInside(directory, resolvedAttempt) || samePath(directory, resolvedAttempt)) throw invalidPhysicalPath();
  } catch (error) {
    if (error?.code === 'ecpan-outbound-path-invalid') throw error;
    throw outboundError('ecpan-outbound-unavailable', '云空间发送临时目录不可用，请检查目录权限。');
  }
  let result;
  let failure;
  let failed = false;
  try {
    result = await operation({ attemptDirectory, resolvedAttempt });
  } catch (error) {
    failed = true;
    failure = error;
  }
  let cleanupPending = false;
  const safeAttempt = resolve(attemptDirectory);
  if (isInside(directory, safeAttempt) && !samePath(directory, safeAttempt)) {
    try {
      await cleanup(safeAttempt, { recursive: true, force: true });
    } catch {
      cleanupPending = true;
    }
  }
  if (failed) {
    if (cleanupPending && failure && (typeof failure === 'object' || typeof failure === 'function')) {
      failure.cleanupPending = true;
      if (failure.receipt && typeof failure.receipt === 'object' && !Array.isArray(failure.receipt)) {
        failure.receipt.cleanupPending = true;
      }
    }
    throw failure;
  }
  if (!cleanupPending) return result;
  if (result && typeof result === 'object' && !Array.isArray(result)) return { ...result, cleanupPending: true };
  return { result, cleanupPending: true };
}

async function stageBuffer(context, pathName, bytes, details) {
  const filePath = join(context.attemptDirectory, pathName);
  if (!isInside(context.attemptDirectory, filePath) || samePath(context.attemptDirectory, filePath)) {
    throw invalidPhysicalPath();
  }
  await writeFile(filePath, bytes, { flag: 'wx', mode: 0o600 });
  const { stats, physical } = await inspectPhysicalPath(filePath, 'file');
  if (stats.size !== bytes.length || !isInside(context.resolvedAttempt, physical)
    || samePath(context.resolvedAttempt, physical)) throw invalidPhysicalPath();
  return Object.freeze({ ...details, size: bytes.length, path: filePath });
}

export function assertEcpanOutboundFilename(value) {
  if (typeof value !== 'string' || !value || value.trim() !== value
    || [...value].length > 120 || Buffer.byteLength(value, 'utf8') > 240
    || value === '.' || value === '..' || /[\\/:*?"<>|\u0000-\u001f\u007f]/u.test(value)
    || /[\u202a-\u202e\u2066-\u2069]/u.test(value) || /[. ]$/u.test(value)
    || WINDOWS_RESERVED_NAME.test(value)) {
    throw outboundError('ecpan-attachment-name-invalid', '附件文件名不安全或超过长度限制。');
  }
  return value;
}

function normalizeMediaType(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string' || value.length > 128) {
    throw outboundError('ecpan-attachment-type-invalid', '附件 MIME 类型无效。');
  }
  const mediaType = value.split(';', 1)[0].trim().toLowerCase();
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u.test(mediaType)) {
    throw outboundError('ecpan-attachment-type-invalid', '附件 MIME 类型无效。');
  }
  return mediaType;
}

function matchesPrefix(bytes, hex) {
  const prefix = Buffer.from(hex, 'hex');
  return bytes.length >= prefix.length && bytes.subarray(0, prefix.length).equals(prefix);
}

function validImage(bytes, extension) {
  switch (extension) {
    case '.png': return matchesPrefix(bytes, '89504e470d0a1a0a') && bytes.length >= 24;
    case '.jpg':
    case '.jpeg': return matchesPrefix(bytes, 'ffd8ff');
    case '.gif': return ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'));
    case '.webp': return bytes.length >= 16 && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
      && bytes.subarray(8, 12).toString('ascii') === 'WEBP';
    case '.bmp': return bytes.subarray(0, 2).toString('ascii') === 'BM';
    default: return false;
  }
}

function validUtf8Text(bytes) {
  if (bytes.includes(0)) return false;
  const text = bytes.toString('utf8');
  return Buffer.from(text, 'utf8').equals(bytes);
}

function validFileContent(bytes, extension) {
  if (matchesPrefix(bytes, '4d5a')) return false;
  if (IMAGE_TYPES[extension]) return validImage(bytes, extension);
  if (TEXT_EXTENSIONS.has(extension)) return validUtf8Text(bytes);
  if (extension === '.pdf') return bytes.subarray(0, 5).toString('ascii') === '%PDF-';
  if (OLE_EXTENSIONS.has(extension)) return matchesPrefix(bytes, 'd0cf11e0a1b11ae1');
  if (OFFICE_OPEN_XML[extension]) {
    return matchesPrefix(bytes, '504b0304') && bytes.includes(Buffer.from('[Content_Types].xml'))
      && bytes.includes(Buffer.from(OFFICE_OPEN_XML[extension]));
  }
  if (extension === '.zip') return matchesPrefix(bytes, '504b0304') || matchesPrefix(bytes, '504b0506')
    || matchesPrefix(bytes, '504b0708');
  if (extension === '.7z') return matchesPrefix(bytes, '377abcaf271c');
  if (extension === '.rar') return matchesPrefix(bytes, '526172211a0700') || matchesPrefix(bytes, '526172211a070100');
  return false;
}

function decodeBase64(value, maximum) {
  if (typeof value !== 'string' || !value || value.length % 4 !== 0
    || value.length > (Math.ceil(maximum / 3) * 4) + 4
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)) {
    throw outboundError('ecpan-attachment-content-invalid', '附件 Base64 内容无效或超过大小限制。');
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length < 1 || bytes.length > maximum || bytes.toString('base64') !== value) {
    throw outboundError('ecpan-attachment-too-large', '附件为空或超过大小限制。');
  }
  return bytes;
}

function limit(value, fallback, name) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > fallback) {
    throw new TypeError(`${name} must be between 1 and ${fallback}`);
  }
  return value;
}

function normalizeAttachment(attachment, index, limits) {
  if (!attachment || typeof attachment !== 'object' || Array.isArray(attachment)) {
    throw outboundError('ecpan-attachment-invalid', `附件 ${index + 1} 不是有效对象。`);
  }
  if (Object.keys(attachment).some(key => !['kind', 'fileName', 'mediaType', 'contentBase64'].includes(key))) {
    throw outboundError('ecpan-attachment-invalid', '附件包含未声明的字段。');
  }
  if (attachment.kind !== 'image' && attachment.kind !== 'file') {
    throw outboundError('ecpan-attachment-type-invalid', '附件 kind 必须为 image 或 file。');
  }
  const fileName = assertEcpanOutboundFilename(attachment.fileName);
  const extension = extname(fileName).toLowerCase();
  const imageType = IMAGE_TYPES[extension];
  if (attachment.kind === 'image' && !imageType) {
    throw outboundError('ecpan-attachment-type-not-allowed', '仅支持 PNG、JPEG、GIF、WebP、BMP 图片。');
  }
  if (attachment.kind === 'file' && !FILE_MEDIA_TYPES[extension]) {
    throw outboundError('ecpan-attachment-type-not-allowed', '该文件扩展名不在安全发送白名单中。');
  }
  const expectedType = imageType ?? null;
  const allowedTypes = expectedType ? [expectedType, 'application/octet-stream'] : FILE_MEDIA_TYPES[extension];
  const mediaType = normalizeMediaType(attachment.mediaType, expectedType ?? 'application/octet-stream');
  if (!allowedTypes.includes(mediaType)) {
    throw outboundError('ecpan-attachment-type-mismatch', '附件扩展名与 MIME 类型不匹配。');
  }
  const maximum = attachment.kind === 'image' ? limits.maxImageBytes : limits.maxFileBytes;
  const bytes = decodeBase64(attachment.contentBase64, maximum);
  if (!validFileContent(bytes, extension)) {
    throw outboundError('ecpan-attachment-content-mismatch', '附件内容与扩展名不匹配或包含不安全内容。');
  }
  return {
    kind: attachment.kind,
    fileName,
    extension,
    mediaType,
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

/** Validate all inputs before provider work, stage real bytes, and always attempt cleanup. */
export async function withEcpanOutboundAttachments(attachments, operation, options = {}) {
  if (!Array.isArray(attachments) || typeof operation !== 'function') {
    throw new TypeError('attachments and an operation are required');
  }
  const limits = {
    maxAttachments: limit(options.maxAttachments, ECPAN_OUTBOUND_LIMITS.maxAttachments, 'maxAttachments'),
    maxImageBytes: limit(options.maxImageBytes, ECPAN_OUTBOUND_LIMITS.maxImageBytes, 'maxImageBytes'),
    maxFileBytes: limit(options.maxFileBytes, ECPAN_OUTBOUND_LIMITS.maxFileBytes, 'maxFileBytes'),
    maxTotalBytes: limit(options.maxTotalBytes, ECPAN_OUTBOUND_LIMITS.maxTotalBytes, 'maxTotalBytes'),
  };
  if (attachments.length > limits.maxAttachments) {
    throw outboundError('ecpan-attachment-count-exceeded', '一次最多发送 8 个附件。');
  }
  const normalized = attachments.map((attachment, index) => normalizeAttachment(attachment, index, limits));
  const totalBytes = normalized.reduce((total, file) => total + file.bytes.length, 0);
  if (totalBytes > limits.maxTotalBytes) {
    throw outboundError('ecpan-attachment-total-too-large', '附件总大小超过一次发送限制。');
  }
  const directory = resolveEcpanOutboundDirectory(options.directory);
  return withAttempt(directory, async context => {
    const files = [];
    for (const [index, file] of normalized.entries()) {
      files.push(await stageBuffer(context, `${index}-${randomUUID()}${file.extension}`, file.bytes, {
        kind: file.kind,
        fileName: file.fileName,
        mediaType: file.mediaType,
        sha256: file.sha256,
      }));
    }
    return operation(Object.freeze(files));
  }, options.cleanup);
}
