export interface PowerApi {
  requestKeepAwake?: (level: 'system' | 'display') => void;
  releaseKeepAwake?: () => void;
}

/**
 * 系统级防息屏/防休眠控制器（基于 chrome.power）。
 *
 * 仅当存在运行中的视频连播或课程联动任务、且用户启用防息屏设置时，
 * 调用 `requestKeepAwake('display')` 阻止息屏与休眠；
 * 任务停止、完成、关闭标签页或关闭开关时立即 `releaseKeepAwake()` 释放。
 */
export function createPowerKeeper(
  power: PowerApi | undefined,
  shouldHold: () => Promise<boolean>,
  onChange?: (holding: boolean) => void,
) {
  let holding = false;
  let seq = 0;

  async function sync(): Promise<boolean> {
    const ticket = ++seq;
    let want = false;
    try {
      want = await shouldHold();
    } catch {
      want = false;
    }
    if (ticket !== seq) return holding;

    if (want && !holding) {
      try {
        power?.requestKeepAwake?.('display');
        holding = true;
        onChange?.(true);
      } catch {
        /* 浏览器不支持或权限受限时静默降级 */
      }
    } else if (!want && holding) {
      try {
        power?.releaseKeepAwake?.();
      } catch {
        /* 忽略 */
      }
      holding = false;
      onChange?.(false);
    }
    return holding;
  }

  function releaseNow(): void {
    seq++;
    if (!holding) return;
    try {
      power?.releaseKeepAwake?.();
    } catch {
      /* 忽略 */
    }
    holding = false;
    onChange?.(false);
  }

  return {
    sync,
    releaseNow,
    isHolding: () => holding,
  };
}

export interface TabsDiscardApi {
  update?: (tabId: number, props: { autoDiscardable?: boolean }) => Promise<unknown>;
}

/**
 * 标签页防休眠/防丢弃守卫（适配 Edge 睡眠标签页 & Chrome 内存节省程序）。
 * 静音视频页或测验页在 Edge 后台会被默认冻结，运行期间将其标记为 autoDiscardable=false，
 * 停止或结束后恢复 autoDiscardable=true。
 */
export function createTabSleepGuard(tabs: TabsDiscardApi | undefined) {
  const protectedTabs = new Set<number>();

  async function sync(activeTabIds: Iterable<number>): Promise<void> {
    const next = new Set(activeTabIds);
    for (const id of next) {
      if (protectedTabs.has(id)) continue;
      protectedTabs.add(id);
      await tabs?.update?.(id, { autoDiscardable: false }).catch(() => {});
    }
    for (const id of [...protectedTabs]) {
      if (next.has(id)) continue;
      protectedTabs.delete(id);
      await tabs?.update?.(id, { autoDiscardable: true }).catch(() => {});
    }
  }

  function forget(tabId: number): void {
    protectedTabs.delete(tabId);
  }

  return {
    sync,
    forget,
    isProtected: (tabId: number) => protectedTabs.has(tabId),
  };
}
