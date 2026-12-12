import { onMessage } from '../../shared/messaging';
import { detectVerificationGate } from '../../shared/videoUtils';
import { findNextChapterTarget, getCurrentChapterTitle, isStudyPage } from './chapterDom';

export { findNextChapterTarget, getCurrentChapterTitle, isStudyPage };

/**
 * 课程学习页顶层导航器：响应 SW 的 CHAPTER_NEXT 指令，点击下一个任务点标签或未完成章节。
 */
export function startChapterNavigator(): void {
  onMessage('CHAPTER_NEXT', async () => {
    if (detectVerificationGate(document)) {
      return {
        ok: false,
        message: '检测到人机验证/人脸识别，已暂停切节，请手动完成后继续',
      };
    }

    const target = findNextChapterTarget(document);
    if (!target) {
      return {
        ok: false,
        message: '已到达最后一节（未找到更多未完成章节）',
      };
    }

    target.el.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
    target.el.click();

    return {
      ok: true,
      chapterTitle: target.label,
      message: `已切换到：${target.label}`,
    };
  });
}
