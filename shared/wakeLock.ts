interface WakeLockSentinelLike {
  released?: boolean;
  release(): Promise<void>;
  addEventListener?: (type: string, listener: () => void) => void;
}

interface NavigatorWithWakeLock {
  wakeLock?: {
    request(type: 'screen'): Promise<WakeLockSentinelLike>;
  };
}

/**
 * 页面层 Screen Wake Lock 辅助保活（与后台 chrome.power 互补）。
 * 浏览器标签页隐藏时系统会自动释放 Wake Lock，重新可见时自动补申；
 * 任务停止或离开页面时立即释放。
 */
export function createScreenWakeLock(
  nav: NavigatorWithWakeLock | undefined = typeof navigator !== 'undefined'
    ? (navigator as unknown as NavigatorWithWakeLock)
    : undefined,
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined,
) {
  let wanted = false;
  let sentinel: WakeLockSentinelLike | null = null;
  let requesting = false;

  async function acquire(): Promise<void> {
    if (!wanted || requesting || sentinel || !nav?.wakeLock?.request) return;
    if (doc?.visibilityState === 'hidden') return;
    requesting = true;
    try {
      const lock = await nav.wakeLock.request('screen');
      if (!wanted) {
        await lock.release().catch(() => {});
        return;
      }
      sentinel = lock;
      lock.addEventListener?.('release', () => {
        if (sentinel === lock) sentinel = null;
      });
    } catch {
      /* 浏览器不支持或处于后台时忽略，由 chrome.power 主保活 */
    } finally {
      requesting = false;
    }
  }

  async function release(): Promise<void> {
    const cur = sentinel;
    sentinel = null;
    if (cur) {
      await cur.release().catch(() => {});
    }
  }

  function setActive(active: boolean): void {
    wanted = active;
    if (active) void acquire();
    else void release();
  }

  function onVisible(): void {
    if (wanted && doc?.visibilityState !== 'hidden') void acquire();
  }

  return {
    setActive,
    onVisible,
    isLocked: () => Boolean(sentinel && !sentinel.released),
  };
}
