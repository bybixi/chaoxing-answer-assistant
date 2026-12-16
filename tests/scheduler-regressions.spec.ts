import { afterEach, expect, it, vi } from 'vitest';
import { Scheduler, isRetryableError } from '../scheduler';
import { requestWithRetry } from '../shared/ai/request';

const options = { concurrency: 1, minGapMs: 0, maxGapMs: 0, maxPerMinute: 60, retries: 1 };
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('HTTP 状态优先于响应体中的网络错误和嵌套状态', () => {
  expect(isRetryableError(new Error('HTTP 401 failed to fetch HTTP 503'))).toBe(false);
  expect(isRetryableError(new Error('HTTP 400 network timeout'))).toBe(false);
  expect(isRetryableError(new DOMException('aborted', 'AbortError'))).toBe(false);
});

it('503 正文中的 timeout 不消耗本地超时预算', async () => {
  vi.useFakeTimers();
  const fn = vi.fn().mockRejectedValueOnce(new Error('HTTP 503 gateway timeout'))
    .mockRejectedValueOnce(new Error('HTTP 503 gateway timeout')).mockResolvedValue('ok');
  const check = expect(requestWithRetry(fn, 2)).resolves.toBe('ok');
  await vi.runAllTimersAsync();
  await check;
});

it('停止时立即结算在途任务，迟到的结果不触发回调', async () => {
  vi.useFakeTimers();
  const scheduler = new Scheduler<number>(options);
  const onTaskDone = vi.fn();
  let finish!: (value: number) => void;
  const run = () => new Promise<number>(resolve => { finish = resolve; });
  const settled = vi.fn();
  const result = scheduler.run([{ id: 'a', priority: 0, run }], { onTaskDone }).then(settled);
  await vi.advanceTimersByTimeAsync(0);
  scheduler.stop();
  await vi.advanceTimersByTimeAsync(0);
  const immediate = settled.mock.calls.length;
  finish(1);
  await result;
  expect(immediate).toBe(1);
  expect(settled.mock.calls[0][0].get('a').status).toBe('skipped');
  expect(onTaskDone).not.toHaveBeenCalled();
});

it('重试同样受每分钟请求数限制', async () => {
  vi.useFakeTimers();
  const scheduler = new Scheduler<number>({ ...options, maxPerMinute: 1 });
  const run = vi.fn().mockRejectedValueOnce(new Error('HTTP 429')).mockResolvedValue(1);
  const result = scheduler.run([{ id: 'a', priority: 0, run }]);
  await vi.advanceTimersByTimeAsync(2000);
  expect(run).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(60000);
  expect((await result).get('a')?.status).toBe('done');
});

it('进度钩子异常不破坏任务结果', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const scheduler = new Scheduler<number>(options);
  const result = await scheduler.run([{ id: 'a', priority: 0, run: async () => 1 }],
    { onProgress: () => { throw new Error('progress'); } });
  expect(result.get('a')?.status).toBe('done');
});
