/**
 * 懒渲染催熟：整卷浏览页的题目是**随滚动逐步生成**的，
 * 没滚到的部分 DOM 里根本不存在 —— 直接解析就会"漏题"。
 *
 * 做法：把页面所有主要滚动容器从头滚到底，动态重算 scrollHeight（防止边滚边长高漏掉后半卷），
 * 支持取消信号，最后恢复原滚动位置（不打扰用户）。
 */

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

interface Scroller {
  el: HTMLElement | null; // null = window
  saved: number;
}

function getMaxScroll(el: HTMLElement | null): number {
  if (el) return Math.max(0, el.scrollHeight - el.clientHeight);
  const doc = document.scrollingElement as HTMLElement | null;
  return doc ? Math.max(0, doc.scrollHeight - doc.clientHeight) : 0;
}

function setScroll(el: HTMLElement | null, y: number): void {
  if (el) el.scrollTop = y;
  else window.scrollTo(0, y);
}

function collectScrollers(): Scroller[] {
  const out: Scroller[] = [];
  const doc = document.scrollingElement as HTMLElement | null;
  if (doc && doc.scrollHeight > doc.clientHeight + 200) {
    out.push({ el: null, saved: window.scrollY });
  }
  const candidates: HTMLElement[] = [];
  document.querySelectorAll<HTMLElement>('div, main, section, ul').forEach((el) => {
    if (el.scrollHeight > el.clientHeight + 300 && el.clientHeight > 400) candidates.push(el);
  });
  candidates
    .sort((a, b) => b.scrollHeight - a.scrollHeight)
    .slice(0, 3)
    .forEach((el) => out.push({ el, saved: el.scrollTop }));
  return out;
}

/** 全量催熟；返回滚动过的容器数（0 表示页面不需要滚动） */
export async function materializeWholePage(
  timeBudgetMs = 8000,
  isCancelled?: () => boolean,
): Promise<number> {
  const scrollers = collectScrollers();
  if (!scrollers.length) return 0;

  const started = Date.now();
  const stepRatio = 0.75; // 每次滚动 0.75 屏，留出重叠避免跳块
  const MAX_STEPS = 80;

  for (const s of scrollers) {
    if (isCancelled?.()) break;
    const viewport = s.el ? s.el.clientHeight : window.innerHeight;
    const step = Math.max(200, viewport * stepRatio);
    let y = 0;
    for (let i = 0; i < MAX_STEPS; i++) {
      if (isCancelled?.() || Date.now() - started > timeBudgetMs) break;
      const curMax = getMaxScroll(s.el);
      if (y > curMax) break;
      setScroll(s.el, y);
      await sleep(120);
      y += step;
    }
    if (!isCancelled?.() && Date.now() - started <= timeBudgetMs) {
      setScroll(s.el, getMaxScroll(s.el));
      await sleep(250);
    }
  }

  // 恢复原位置
  for (const s of scrollers) {
    setScroll(s.el, s.saved);
  }
  await sleep(150);
  return scrollers.length;
}
