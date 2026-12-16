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
  'videoKeepAwake',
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

  // 地址或密钥类型错误时不能只采用另一半，避免错误地与旧配置配对。
  for (const key of ['apiBase', 'apiKey']) {
    if (Object.hasOwn(obj, key) && typeof obj[key] !== 'string') {
      return { ok: false, error: 'API 地址和 API Key 必须是字符串' };
    }
  }
  for (const k of STRING_KEYS) {
    if (!Object.hasOwn(obj, k)) continue;
    if (typeof obj[k] !== 'string') continue;
    const trimmed = (obj[k] as string).trim();
    if (k === 'thinkingEffort') {
      if (VALID_EFFORTS.has(trimmed)) patch[k] = trimmed;
      else clamped = true;
    } else {
      patch[k] = trimmed;
    }
  }
  if (typeof patch.apiBase === 'string' && patch.apiBase) {
    const check = validateApiBase(patch.apiBase);
    if (!check.ok) return check;
  }

  for (const k of BOOL_KEYS) {
    if (!Object.hasOwn(obj, k)) continue;
    if (typeof obj[k] === 'boolean') patch[k] = obj[k];
  }

  for (const [k, range] of Object.entries(NUMBER_RANGES) as [
    keyof Settings,
    { min: number; max: number },
  ][]) {
    if (!Object.hasOwn(obj, k)) continue;
    const value = obj[k];
    if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) continue;
    const num = Number(value);
    if (!Number.isFinite(num)) continue;
    const rounded = k === 'minConfidence' || k === 'videoRate' ? num : Math.trunc(num);
    const next = Math.min(range.max, Math.max(range.min, rounded));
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
    if (!/^https?:\/\/[^/]/i.test(trimmed) || /[\s\\?#]/.test(trimmed)) {
      return { ok: false, error: '请填写完整 HTTP(S) 地址，不含空格、查询参数或片段' };
    }
    if (parsed.username || parsed.password || parsed.hostname.includes('*')) {
      return { ok: false, error: 'API 地址不能包含登录信息或通配符' };
    }
    return { ok: true, origin: parsed.origin };
  } catch {
    return { ok: false, error: 'API 地址格式不合法（示例：https://api.deepseek.com）' };
  }
}

/** 与 ai/client 的 joinUrl 一致，根地址、/v1 和完整端点可能指向同一请求。 */
export function sameApiEndpoint(a: string, b: string): boolean {
  function endpoint(base: string): string {
    const url = base.trim().replace(/\/+$/, '');
    if (url.endsWith('/chat/completions')) return new URL(url).href;
    return new URL(url + (/\/v\d+$/.test(url) ? '' : '/v1') + '/chat/completions').href;
  }
  return typeof a === 'string' && typeof b === 'string' &&
    validateApiBase(a).ok && validateApiBase(b).ok && endpoint(a) === endpoint(b);
}
