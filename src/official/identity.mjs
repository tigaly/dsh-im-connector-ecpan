import { createHash } from 'node:crypto';

export const ECPAN_NATIVE_CREDENTIAL = 'ecpan-cdp-local';
export const DEFAULT_ECPAN_ORIGIN = 'http://127.0.0.1:9222';

function identityError(code, message, options) {
  return Object.assign(new Error(message, options), { code });
}

export function normalizeEcpanAccountId(value) {
  if (typeof value !== 'string' || !value || value.trim() !== value || value.length > 256) {
    throw identityError('ecpan-secret-invalid', 'Ecpan accountId must be a non-empty, trimmed string of at most 256 characters.');
  }
  return value;
}

export function normalizeEcpanOrigin(value = DEFAULT_ECPAN_ORIGIN) {
  if (typeof value !== 'string' || value.trim() !== value) {
    throw identityError('ecpan-origin-invalid', 'Ecpan origin must be a trimmed loopback HTTP URL.');
  }
  let url;
  try {
    url = new URL(value);
  } catch (error) {
    throw identityError('ecpan-origin-invalid', 'Ecpan origin must be a valid loopback HTTP URL.', { cause: error });
  }
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
  if (url.protocol !== 'http:' || !loopback || url.username || url.password
    || url.pathname !== '/' || url.search || url.hash) {
    throw identityError('ecpan-origin-invalid', 'Ecpan origin must be an HTTP loopback origin without credentials, a path, a query or a fragment.');
  }
  return url.origin;
}

/** Stable public bot id; the account id itself is never put in the appId. */
export function ecpanAppId(origin, accountId) {
  const normalizedOrigin = normalizeEcpanOrigin(origin);
  const normalizedAccountId = normalizeEcpanAccountId(accountId);
  const digest = createHash('sha256')
    .update(normalizedOrigin)
    .update('\0')
    .update(normalizedAccountId)
    .digest('hex')
    .slice(0, 24);
  return `local-${digest}`;
}

export function createEcpanSecret(accountId) {
  return JSON.stringify({
    version: 1,
    kind: ECPAN_NATIVE_CREDENTIAL,
    accountId: normalizeEcpanAccountId(accountId),
  });
}

/** Parse the only credential shape accepted by this adapter, without logging its source text. */
export function parseEcpanSecret(secret) {
  if (typeof secret !== 'string' || !secret) {
    throw identityError('ecpan-secret-invalid', 'The Ecpan credential must be a non-empty JSON string.');
  }
  let value;
  try {
    value = JSON.parse(secret);
  } catch (error) {
    throw identityError('ecpan-secret-invalid', 'The Ecpan credential is not valid JSON.', { cause: error });
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw identityError('ecpan-secret-invalid', 'The Ecpan credential must be a JSON object.');
  }
  const keys = Object.keys(value).sort();
  if (keys.join(',') !== 'accountId,kind,version'
    || value.version !== 1 || value.kind !== ECPAN_NATIVE_CREDENTIAL) {
    throw identityError('ecpan-secret-invalid', 'The Ecpan credential has an unsupported version, kind or field set.');
  }
  return Object.freeze({ version: 1, kind: ECPAN_NATIVE_CREDENTIAL, accountId: normalizeEcpanAccountId(value.accountId) });
}

export function normalizeEcpanIdentity(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw identityError('ecpan-identity-invalid', 'The Ecpan provider returned no account identity.');
  }
  const accountId = normalizeEcpanAccountId(value.accountId);
  if (typeof value.displayName !== 'string' || !value.displayName.trim()) {
    throw identityError('ecpan-identity-invalid', 'The Ecpan provider returned no account display name.');
  }
  return Object.freeze({ accountId, displayName: value.displayName.trim() });
}

export function assertEcpanAppId(appId, origin, accountId) {
  const expected = ecpanAppId(origin, accountId);
  if (appId !== expected) {
    throw identityError('ecpan-identity-mismatch', 'The Ecpan appId does not belong to the configured origin and credential.');
  }
  return expected;
}
