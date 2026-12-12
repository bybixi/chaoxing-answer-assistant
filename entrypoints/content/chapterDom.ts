/**
 * 学习通课程章节树 & 任务点标签页 DOM 解析（纯 DOM 逻辑，可单测）。
 * 兼容新版 mooc2（.posCatalog_select / .prev_ul）与旧版 mooc1（.cells / .tabtags）。
 */

export interface NextChapterTarget {
  kind: 'tab' | 'chapter';
  el: HTMLElement;
  label: string;
}

function cleanLabel(raw: string | null | undefined): string {
  return (raw ?? '').replace(/\s+/g, ' ').trim();
}

export function isStudyPage(): boolean {
  return /\/mycourse\/studentstudy/i.test(location.href);
}

/** 读取当前正在学习的章节标题 */
export function getCurrentChapterTitle(doc: Document = document): string {
  const el =
    doc.querySelector<HTMLElement>('.posCatalog_active .posCatalog_name') ??
    doc.querySelector<HTMLElement>('.prev_title') ??
    doc.querySelector<HTMLElement>('.cells .currents a') ??
    doc.querySelector<HTMLElement>('.chapterText');
  return cleanLabel(el?.getAttribute('title') || el?.textContent);
}

/** 判断某章节条目是否仍有未完成任务点 */
function hasUnfinishedTask(item: HTMLElement): boolean {
  if (
    item.querySelector(
      '.catalog_points_yi, .jobUnfinishCount, .orangeNew, .roundpointStudent.orange01, .bntHoverTip',
    )
  ) {
    // mooc2 的 .catalog_points_yi 在未完成时带数字或非已完成态；
    // 若明确有 orange01 / jobUnfinishCount / orangeNew 则确定未完成
    if (item.querySelector('.jobUnfinishCount, .orangeNew, .roundpointStudent.orange01')) {
      return true;
    }
    const yi = item.querySelector<HTMLElement>('.catalog_points_yi');
    if (yi && cleanLabel(yi.textContent) !== '') return true;
  }
  return false;
}

/**
 * 寻找下一个需要学习的目标：
 *  1. 优先检查当前章节顶部的多任务点标签页（如同一节里有"视频 1"→"视频 2"或"章节测验"）；
 *  2. 若已是本节最后一个标签页，则在左侧章节目录中寻找当前章之后的下一未完成章节（若目录无状态徽标，则顺序取下一节）。
 */
export function findNextChapterTarget(doc: Document = document): NextChapterTarget | null {
  // ── 1. 当前节内任务点标签页 ──
  // mooc2: .prev_ul li
  const mooc2Tabs = Array.from(doc.querySelectorAll<HTMLElement>('.prev_ul li'));
  if (mooc2Tabs.length > 1) {
    const activeIdx = mooc2Tabs.findIndex((li) => li.classList.contains('active'));
    if (activeIdx >= 0 && activeIdx + 1 < mooc2Tabs.length) {
      const nextLi = mooc2Tabs[activeIdx + 1];
      const clickEl = nextLi.querySelector<HTMLElement>('a, span') ?? nextLi;
      return {
        kind: 'tab',
        el: clickEl,
        label: cleanLabel(clickEl.getAttribute('title') || clickEl.textContent) || `标签 ${activeIdx + 2}`,
      };
    }
  }

  // mooc1: .tabtags span[id^="dct"]
  const mooc1Tabs = Array.from(doc.querySelectorAll<HTMLElement>('.tabtags span[id^="dct"]'));
  if (mooc1Tabs.length > 1) {
    const activeIdx = mooc1Tabs.findIndex((sp) => sp.classList.contains('currents'));
    if (activeIdx >= 0 && activeIdx + 1 < mooc1Tabs.length) {
      const nextTab = mooc1Tabs[activeIdx + 1];
      return {
        kind: 'tab',
        el: nextTab,
        label: cleanLabel(nextTab.getAttribute('title') || nextTab.textContent) || `标签 ${activeIdx + 2}`,
      };
    }
  }

  // ── 2. 左侧章节目录：mooc2 ──
  const mooc2Items = Array.from(doc.querySelectorAll<HTMLElement>('.posCatalog_select')).filter(
    (el) => !!el.querySelector('.posCatalog_name'),
  );
  if (mooc2Items.length > 0) {
    const curIdx = mooc2Items.findIndex((el) => el.classList.contains('posCatalog_active'));
    const after = curIdx >= 0 ? mooc2Items.slice(curIdx + 1) : mooc2Items;
    if (after.length === 0) return null;

    // 若目录中有任一条目带完成状态徽标，则优先跳往下一个带未完成任务点的章节；否则顺序下一节
    const anyBadges = mooc2Items.some(
      (el) => !!el.querySelector('.catalog_points_yi, .catalog_points_er, .jobUnfinishCount, .icon_Completed'),
    );
    const picked = anyBadges
      ? after.find(hasUnfinishedTask) ?? null
      : after[0];
    if (!picked) return null;

    const clickEl = picked.querySelector<HTMLElement>('.posCatalog_name') ?? picked;
    return {
      kind: 'chapter',
      el: clickEl,
      label: cleanLabel(clickEl.getAttribute('title') || clickEl.textContent) || '下一节',
    };
  }

  // ── 3. 左侧章节目录：mooc1 ──
  const mooc1Items = Array.from(doc.querySelectorAll<HTMLElement>('.cells')).filter(
    (el) => !!el.querySelector('h4 a, h5 a, a'),
  );
  if (mooc1Items.length > 0) {
    const curIdx = mooc1Items.findIndex(
      (el) => el.classList.contains('currents') || !!el.querySelector('.currents'),
    );
    const after = curIdx >= 0 ? mooc1Items.slice(curIdx + 1) : mooc1Items;
    if (after.length === 0) return null;

    const anyBadges = mooc1Items.some(
      (el) => !!el.querySelector('.roundpointStudent'),
    );
    const picked = anyBadges ? after.find(hasUnfinishedTask) ?? null : after[0];
    if (!picked) return null;

    const clickEl = picked.querySelector<HTMLElement>('h4 a, h5 a, a') ?? picked;
    return {
      kind: 'chapter',
      el: clickEl,
      label: cleanLabel(clickEl.getAttribute('title') || clickEl.textContent) || '下一节',
    };
  }

  return null;
}
