import { describe, expect, it, vi } from 'vitest';
import { createPowerKeeper, createTabSleepGuard } from '../shared/keepAwake';
import { createScreenWakeLock } from '../shared/wakeLock';
import { sanitizeSettings } from '../shared/settingsSanitize';
import { DEFAULT_SETTINGS } from '../shared/types/settings';

describe('系统级防息屏保活（chrome.power）', () => {
  it('运行中申请 display 防息屏且幂等，停止或关闭设置后立即释放', async () => {
    const requestKeepAwake = vi.fn();
    const releaseKeepAwake = vi.fn();
    const events: boolean[] = [];
    let active = false;

    const keeper = createPowerKeeper(
      { requestKeepAwake, releaseKeepAwake },
      async () => active,
      (h) => events.push(h),
    );

    await keeper.sync();
    expect(requestKeepAwake).not.toHaveBeenCalled();
    expect(keeper.isHolding()).toBe(false);

    active = true;
    await keeper.sync();
    await keeper.sync();
    expect(requestKeepAwake).toHaveBeenCalledTimes(1);
    expect(requestKeepAwake).toHaveBeenCalledWith('display');
    expect(keeper.isHolding()).toBe(true);

    active = false;
    await keeper.sync();
    await keeper.sync();
    expect(releaseKeepAwake).toHaveBeenCalledTimes(1);
    expect(keeper.isHolding()).toBe(false);
    expect(events).toEqual([true, false]);
  });

  it('并发 sync 时旧的异步结果不会覆盖较新的释放指令', async () => {
    const requestKeepAwake = vi.fn();
    const releaseKeepAwake = vi.fn();
    let resolveFirst!: (v: boolean) => void;
    let calls = 0;

    const keeper = createPowerKeeper({ requestKeepAwake, releaseKeepAwake }, () => {
      calls++;
      if (calls === 1) return new Promise<boolean>((r) => (resolveFirst = r));
      return Promise.resolve(false);
    });

    const first = keeper.sync();
    const second = keeper.sync();
    await second;
    resolveFirst(true);
    await first;

    expect(requestKeepAwake).not.toHaveBeenCalled();
    expect(keeper.isHolding()).toBe(false);
  });

  it('videoKeepAwake 默认开启并支持设置清洗校验', () => {
    expect(DEFAULT_SETTINGS.videoKeepAwake).toBe(true);
    expect(sanitizeSettings({ videoKeepAwake: false })).toEqual({
      ok: true,
      patch: { videoKeepAwake: false },
      clamped: false,
    });
    expect(sanitizeSettings({ videoKeepAwake: 'yes' })).toEqual({
      ok: true,
      patch: {},
      clamped: false,
    });
  });
});

describe('页面层 Screen Wake Lock 辅助保活', () => {
  it('启动后申请 screen 锁，系统释放后切回前台自动补锁，停止后释放', async () => {
    let onRelease: (() => void) | undefined;
    const release = vi.fn(async () => {});
    const request = vi.fn(async () => ({
      released: false,
      release,
      addEventListener: (_type: string, fn: () => void) => {
        onRelease = fn;
      },
    }));

    const doc = { visibilityState: 'visible' } as Document;
    const lock = createScreenWakeLock({ wakeLock: { request } }, doc);

    lock.setActive(true);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    expect(lock.isLocked()).toBe(true);

    // 模拟切后台系统自动释放 Wake Lock
    onRelease?.();
    expect(lock.isLocked()).toBe(false);

    // 切回前台自动续锁
    lock.onVisible();
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(lock.isLocked()).toBe(true);

    // 停止任务立即释放
    lock.setActive(false);
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
    expect(lock.isLocked()).toBe(false);
  });
});

describe('Edge 睡眠标签页防冻结守卫（autoDiscardable）', () => {
  it('运行期对课程标签页关闭 autoDiscardable，停止后恢复，关闭标签页不报错', async () => {
    const update = vi.fn(async () => ({}));
    const guard = createTabSleepGuard({ update });

    await guard.sync([10]);
    await guard.sync([10]); // 幂等
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(10, { autoDiscardable: false });
    expect(guard.isProtected(10)).toBe(true);

    await guard.sync([]);
    expect(update).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenLastCalledWith(10, { autoDiscardable: true });
    expect(guard.isProtected(10)).toBe(false);

    await guard.sync([20]);
    guard.forget(20);
    await guard.sync([]);
    expect(update).toHaveBeenCalledTimes(3); // 已关闭标签页不再发恢复请求
  });
});
