import { isRetryableError, withRetry } from '../../scheduler';

function isTimeoutError(err: unknown): boolean {
  const name =
    typeof err === 'object' && err !== null && 'name' in err
      ? String((err as { name: unknown }).name)
      : '';
  if (name === 'TimeoutError') return true;
  const msg = String((err as Error)?.message ?? err);
  if (/(?:^\s*|\bHTTP\s+)[45]\d\d\b/i.test(msg)) return false;
  return /timed?\s*out/i.test(msg);
}

/**
 * AI 请求的退避重试封装。
 *
 * 注意：429 / 5xx 等瞬时错误完整使用 retries 次数；
 * 但超时类错误（90s）最多只重试 1 次，避免单个卡死连接被放大成 4×90s 干等。
 */
export async function requestWithRetry<T>(
  fn: () => Promise<T>,
  retries: number,
  baseDelayMs = 1000,
): Promise<T> {
  let timeoutAttempts = 0;
  return withRetry(fn, {
    retries: Math.max(0, retries),
    baseDelayMs,
    shouldRetry: (err) => {
      if (!isRetryableError(err)) return false;
      if (isTimeoutError(err)) {
        if (timeoutAttempts >= 1) return false;
        timeoutAttempts += 1;
      }
      return true;
    },
  });
}

/** 单次 AI 请求的超时上限：兼顾思考模式推理耗时与卡死熔断 */
export const AI_TIMEOUT_MS = 90_000;
