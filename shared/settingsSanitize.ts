import type { Settings } from './types/settings';

/** 数值字段的有效范围（超出即钳制） */
export const NUMBER_RANGES: Partial<Record<keyof Settings, { min: number; max: number }>> = {
  concurrency: { min: 1, max: 10 },
  minGapMs: { min: 0, max: 60_000 },
  maxGapMs: { min: 0, max: 60_000 },
  maxPerMinute: { min: 1, max: 600 },
  retries: { min: 0, max: 5 },
  validateRetries: { min: 0, max: 5 },
  minConfidence: { min: 0, max: 1 },
  videoRate: { min: 0.5, max: 2 },
};

const STRING_KEYS: (keyof Settings)[] = ['apiBase', 'apiKey', 'model', 'visionModel', 'thinkingEffort'];
const BOOL_KEYS: (keyof Settings)[] = [
  'enabled',
  'thinking',
  'reviewLowConfidence',
  'autoRun',
  'autoSubmit',
  'videoMuted',
  'videoAutoNext',
  'videoAutoStart',
];
const VALID_EFFORTS = new Set(['low', 'medium', 'high']);

export type SanitizeResult =
  | { ok: true; patch: Partial<Settings>; clamped: boolean }
  | { ok: false; error: string };

/** 校验并清洗设置补丁（供设置页保存、JSON 导入共用） */
export function sanitizeSettings(raw: unknown): SanitizeResult {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, error: '配置必须是一个 JSON 对象' };
  }

  const obj = raw as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  let clamped = false;

  for (const k of STRING_KEYS) {
    if (!(k in obj) || obj[k] === undefined || obj[k] === null) continue;
    if (typeof obj[k] !== 'string') continue;
    const trimmed = (obj[k] as string).trim();
    if (k === 'thinkingEffort') {
      if (VALID_EFFORTS.has(trimmed)) patch[k] = trimmed;
      else clamped = true;
    } else {
      patch[k] = trimmed;
    }
  }

  for (const k of BOOL_KEYS) {
    if (!(k in obj) || obj[k] === undefined) continue;
    if (typeof obj[k] === 'boolean') patch[k] = obj[k];
  }

  for (const [k, range] of Object.entries(NUMBER_RANGES) as [
    keyof Settings,
    { min: number; max: number },
  ][]) {
    if (!(k in obj) || obj[k] === undefined || obj[k] === null || obj[k] === '') continue;
    const num = typeof obj[k] === 'number' ? obj[k] : Number(obj[k]);
    if (!Number.isFinite(num)) continue;
    const next = Math.min(range.max, Math.max(range.min, num));
    if (next !== num) clamped = true;
    patch[k] = next;
  }

  if (typeof patch.minGapMs === 'number' && typeof patch.maxGapMs === 'number') {
    if (patch.minGapMs > patch.maxGapMs) {
      patch.minGapMs = patch.maxGapMs;
      clamped = true;
    }
  }

  return { ok: true, patch: patch as Partial<Settings>, clamped };
}

/** 校验 API 地址格式，并返回标准 origin（用于可选权限申请） */
export function validateApiBase(
  url: string,
): { ok: true; origin: string } | { ok: false; error: string } {
  const trimmed = url.trim();
  if (!trimmed) return { ok: false, error: 'API 地址不能为空' };
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { ok: false, error: 'API 地址必须以 http:// 或 https:// 开头' };
    }
    return { ok: true, origin: parsed.origin };
  } catch {
    return { ok: false, error: 'API 地址格式不合法（示例：https://api.deepseek.com）' };
  }
}
