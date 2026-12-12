/**
 * 整卷侦测（设计文档 §4.1 第①步）。
 *
 * 学习通作业可能异步渲染，用 MutationObserver + DOM 稳定检测，
 * 同时比对题目数量和题目指纹，确保 SPA 换一份相同题数的试卷时仍能重新触发。
 */

import { SELECTORS } from './parse/selectors';

const DEBOUNCE_MS = 600;
const STABLE_MS = 1200;

export function watchForQuestions(
  onStable: (count: number) => void,
  signal: { stopped: boolean },
): void {
  let debounceTimer: number | undefined;
  let stableTimer: number | undefined;
  let lastCount = -1;
  let lastFingerprint = '';
  let settled = false;

  const inspectDom = () => {
    const items = document.querySelectorAll<HTMLElement>(SELECTORS.questionItem);
    const count = items.length;
    if (count === 0) return { count: 0, fp: '' };
    const parts: string[] = [];
    for (let i = 0; i < Math.min(count, 5); i++) {
      parts.push(
        items[i].getAttribute('data') ?? (items[i].textContent ?? '').trim().slice(0, 32),
      );
    }
    return { count, fp: `${count}:${parts.join('|')}` };
  };

  const scheduleCheck = () => {
    if (signal.stopped) return;
    window.clearTimeout(debounceTimer);
    debounceTimer = window.setTimeout(() => {
      const { count, fp } = inspectDom();
      if (count === 0) return;

      // 数量或指纹变化了，重新等待稳定
      if (count !== lastCount || fp !== lastFingerprint) {
        lastCount = count;
        lastFingerprint = fp;
        settled = false;
      }

      window.clearTimeout(stableTimer);
      stableTimer = window.setTimeout(() => {
        if (signal.stopped || settled) return;
        settled = true;
        onStable(inspectDom().count);
      }, STABLE_MS);
    }, DEBOUNCE_MS);
  };

  const observer = new MutationObserver(() => {
    // ★ settled 之后若题目数量或指纹发生变化（SPA 切卷），必须重新触发侦测
    if (settled) {
      const { count, fp } = inspectDom();
      if (count > 0 && (count !== lastCount || fp !== lastFingerprint)) {
        settled = false;
        lastCount = count;
        lastFingerprint = fp;
      } else {
        return;
      }
    }
    scheduleCheck();
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });

  scheduleCheck(); // 页面已加载完成的情况
}
