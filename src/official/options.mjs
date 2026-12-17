import z from '@deepseek-ai/schemastery';
import { DEFAULT_ECPAN_ORIGIN, normalizeEcpanOrigin } from './identity.mjs';

export const DEFAULT_ECPAN_OPTIONS = Object.freeze({
  origin: DEFAULT_ECPAN_ORIGIN,
  baseline: 'latest',
  heartbeatIntervalMs: 30_000,
  historyPageSize: 50,
  maxHistoryPages: 5,
  maxHistoryMessages: 200,
});

export const ECPAN_OPTION_KEYS = Object.freeze([
  'origin',
  'baseline',
  'heartbeatIntervalMs',
  'historyPageSize',
  'maxHistoryPages',
  'maxHistoryMessages',
]);

const optionShape = z.object({
  origin: z.string().default(DEFAULT_ECPAN_OPTIONS.origin),
  baseline: z.union(['latest', 'startup']).default(DEFAULT_ECPAN_OPTIONS.baseline),
  heartbeatIntervalMs: z.number().min(1_000).max(300_000).default(DEFAULT_ECPAN_OPTIONS.heartbeatIntervalMs),
  historyPageSize: z.number().min(1).max(100).default(DEFAULT_ECPAN_OPTIONS.historyPageSize),
  maxHistoryPages: z.number().min(1).max(100).default(DEFAULT_ECPAN_OPTIONS.maxHistoryPages),
  maxHistoryMessages: z.number().min(1).max(10_000).default(DEFAULT_ECPAN_OPTIONS.maxHistoryMessages),
});

function validate(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Ecpan options must be an object.');
  }
  const unknown = Object.keys(value).find(key => !ECPAN_OPTION_KEYS.includes(key));
  if (unknown) {
    throw new TypeError(`Unknown Ecpan option "${unknown}"; credentials and account ids are not public options.`);
  }
  // Schemastery transform validates both the resolved value and its adapted
  // input. The latter has no defaults yet, so apply the same public defaults.
  value = { ...DEFAULT_ECPAN_OPTIONS, ...value };
  for (const key of ['heartbeatIntervalMs', 'historyPageSize', 'maxHistoryPages', 'maxHistoryMessages']) {
    if (!Number.isSafeInteger(value[key])) throw new TypeError(`Ecpan option ${key} must be an integer.`);
  }
  return Object.freeze({
    origin: normalizeEcpanOrigin(value.origin),
    baseline: value.baseline,
    heartbeatIntervalMs: value.heartbeatIntervalMs,
    historyPageSize: value.historyPageSize,
    maxHistoryPages: value.maxHistoryPages,
    maxHistoryMessages: value.maxHistoryMessages,
  });
}

/** Schemastery preserves unknown object keys, so the transform explicitly rejects them. */
export const EcpanOptions = z.transform(optionShape, validate);

export function resolveEcpanOptions(value = {}) {
  return EcpanOptions(value);
}
