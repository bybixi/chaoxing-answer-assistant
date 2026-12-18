import { onMessage } from '../../shared/messaging';
import { detectVerificationGate } from '../../shared/videoUtils';
import { cardState, chapterKey, currentTask, findNextChapterTarget, navigationCheck, taskTabs } from './chapterDom';

export { findNextChapterTarget, getCurrentChapterTitle, isStudyPage } from './chapterDom';

function visible(el: HTMLElement) {
  if (el.closest('[hidden],[aria-hidden="true"]')) return false;
  for (let node: HTMLElement|null = el; node; node = node.parentElement) {
    const style = node.ownerDocument.defaultView?.getComputedStyle(node) ?? node.style;
    if (style.display === 'none' || style.visibility === 'hidden') return false;
  }
  return true;
}

function pendingTitle(doc: Document) {
  const jobs = [...doc.querySelectorAll<HTMLElement>('.ans-job')].filter(job=>
    !job.closest('.ans-job-finished') && visible(job));
  if (jobs.length !== 1) return;
  const title = jobs[0].querySelector<HTMLElement>('.ans-job-title');
  return title && visible(title) ? title : undefined;
}

function verification(loaded?: Document|null) {
  return detectVerificationGate(document) || (loaded?.querySelectorAll && detectVerificationGate(loaded));
}

function inspectCardDocument(doc: Document): 'video' | 'quiz' | 'document' | null {
  try {
    const frames = [...doc.querySelectorAll<HTMLIFrameElement>('iframe')];
    const hasVideo = frames.some(f => {
      const src = f.getAttribute('src') || f.src || '';
      return /(?:video|multimedia)/i.test(src) || f.classList.contains('ans-insertvideo-online');
    });
    const hasUnfinishedVideo = frames.some(f => {
      const src = f.getAttribute('src') || f.src || '';
      return (/(?:video|multimedia)/i.test(src) || f.classList.contains('ans-insertvideo-online')) &&
        !f.closest('.ans-job-finished');
    });
    const hasQuiz = frames.some(f => {
      const src = f.getAttribute('src') || f.src || '';
      return /(?:\/work|doHomeWork|dowork|quiz)/i.test(src) || f.classList.contains('ans-insertwork-online');
    });
    const hasUnfinishedQuiz = frames.some(f => {
      const src = f.getAttribute('src') || f.src || '';
      return (/(?:\/work|doHomeWork|dowork|quiz)/i.test(src) || f.classList.contains('ans-insertwork-online')) &&
        !f.closest('.ans-job-finished');
    });
    if (hasUnfinishedVideo) return 'video';
    if (!hasUnfinishedVideo && hasUnfinishedQuiz) return 'quiz';
    if (!hasVideo && hasQuiz && !hasUnfinishedQuiz) return 'document';
    if (hasVideo && !hasUnfinishedVideo && !hasUnfinishedQuiz &&
        doc.readyState === 'complete' &&
        !doc.querySelector('.ans-job:not(.ans-job-finished), .ans-attach-ct:not(.ans-job-finished) .ans-job-icon')) {
      return 'document';
    }
    if (!hasVideo && !hasQuiz) {
      const hasNonVideoAttachment =
        frames.some(f => /(?:pdf|ppt|doc|book|read|hyperlink|audio)/i.test(f.getAttribute('src') || f.src || '')) ||
        Boolean(doc.querySelector('.ans-attach-ct .ans-job-finished, .ans-book, .ans-hyperlink, .ans-insertdoc-online')) ||
        (doc.readyState === 'complete' &&
          Boolean(doc.querySelector('.ans-cc')) &&
          !doc.querySelector('video, .TiMu, .questionLi, .ans-job:not(.ans-job-finished)'));
      if (hasNonVideoAttachment) return 'document';
    }
  } catch {
    /* 忽略跨域或分离文档异常 */
  }
  return null;
}

const VIDEO_TITLE_SUFFIX = /(?:讲解|讲评|解析|视频|微课|录像|回放|答疑|示范|演示|操作|习题课|练习课|讨论|导学)$/;

export function taskStatus() {
  const {loaded,loading} = cardState();
  if (verification(loaded)) return 'verification';
  if (loading) return 'unknown';
  // 卡片实际 DOM 优先于标签标题猜测：避免「3习题讲解」等纯视频页被标题误判为测验。
  const cardKind = loaded?.querySelectorAll ? inspectCardDocument(loaded) : null;
  if (cardKind === 'video') return 'unknown';
  if (cardKind) return cardKind;
  const all = taskTabs(document);
  const tab = all.length ? currentTask(document,all) : pendingTitle(loaded?.querySelectorAll ? loaded : document);
  if (tab) {
    const titles = [tab.title,tab.textContent,tab.querySelector('[title]')?.getAttribute('title')];
    if (titles.some(title=>{
      const compact = title?.replace(/\s/g,'') ?? '';
      if (!compact || VIDEO_TITLE_SUFFIX.test(compact)) return false;
      return /(?:章节|随堂|课后|单元)?(?:测验|测试|练习|习题)|(?:章节|课后)作业|^(?:\d+(?:\.\d+)*)?作业$/.test(compact);
    })) return 'quiz';
    if (all.length && titles.some(title=>
      /^\s*(?:\d+(?:\.\d+)*\s*)?(?:文档|课件|阅读|阅读材料|讨论|讨论区|PPT|PDF|讲义|学习资料|资料|导读|章节导读|预习|拓展|拓展阅读|小结|纲要)\s*$/i.test(title ?? '')
    )) return 'document';
  }
  return 'unknown';
}

export async function advanceChapter() {
  const before = cardState();
  if (verification(before.loaded)) return {ok:false,message:'检测到验证，请手动完成后继续'};
  const target = findNextChapterTarget();
  if (!target) return {ok:false,message:'没有找到后续可用的任务点，请检查课程目录'};
  const arrived = navigationCheck(target);
  target.el.scrollIntoView?.({block:'center',behavior:'instant'});
  target.el.click();
  // Avoid a second click while the platform is switching asynchronously.
  const start = Date.now();
  let deadline = start+8000;
  do {
    await new Promise(resolve=>setTimeout(resolve,200));
    const card = cardState();
    if (verification(card.loaded)) return {ok:false,message:'切节需要验证，请手动完成后继续'};
    if (card.loading || (before.frame && !card.frame)) {
      // Allow a slow replacement to settle, without extending unchanged or wrong pages.
      deadline = Math.min(start+20000,Date.now()+8000);
      continue;
    }
    if (arrived()) {
      return {ok:true,chapterTitle:target.label,message:'已切换到 '+target.label};
    }
  } while (Date.now()<deadline);
  return {ok:false,message:'点击后章节未变化，请检查是否有弹窗或章节未开放'};
}

export function startChapterNavigator(): void {
  let pending: ReturnType<typeof advanceChapter> | undefined;
  onMessage('CHAPTER_NEXT', () => {
    pending ??= advanceChapter().finally(()=>{ pending=undefined; });
    return pending;
  });
  onMessage('CHAPTER_STATUS', () => ({kind:taskStatus(),key:chapterKey()}));
}
