import { defineContentScript, browser } from '#imports';
import { registerChapter } from './chapterQuiz';
import { detectRole } from './role';
import { startEngine } from './engine';
import { startExamEngine } from './examEngine';
import { startShell } from './ui/floatBall';
import { runWholePage, stopWholePage } from './wholePage';
import { solveCurrentQuestion } from './single';
import { isStudyPage, startChapterNavigator } from './chapterNav';
import { isVideoFrame, startVideoHelper } from './video';
import { createRouter, onMessage, sendToBackground } from '../../shared/messaging';
import { isExamPage, isExamStylePage } from './parse/exam';

/**
 * 内容脚本入口：学习通是「顶层壳 + 多个跨域 iframe」结构，
 * 这里会在每个 frame 里各实例化一次，按页面角色启动对应能力：
 *  - 课程学习顶层页（studentstudy）→ 章节导航 + 浮球指令中心
 *  - 视频播放器 iframe（ananas/modules/video）→ HTML5 视频连播助手
 *  - 考试页 / 作业页 / 嵌套答题 iframe → 自动答题引擎
 */
export default defineContentScript({
  matches: [
    'https://*.chaoxing.com/*',
    'https://*.chaoxing.com.cn/*',
    'https://*.chaoxing.cn/*',
  ],
  allFrames: true, // ★ 必开，否则注入不进作业与视频 iframe
  runAt: 'document_idle',

  main() {
    // 顶层同步注册唯一监听器
    browser.runtime.onMessage.addListener(createRouter());

    const isTop = window.top === window;
    if (!isTop) registerChapter();

    // 1. 课程学习页顶层壳：章节跳转控制 + 浮球指令中心
    if (isTop && isStudyPage()) {
      startChapterNavigator();
      startShell();
      return;
    }

    // 2. 视频播放器 iframe（或直接打开的视频页）
    if (isVideoFrame()) {
      startVideoHelper();
      if (isTop) startShell();
      return;
    }

    // 3. 结构化答题页 = 考试页 + 作业页（mooc2/work/dowork）+ 整卷预览页
    if (isExamPage() || isExamStylePage()) {
      if (isTop) {
        if (isExamPage()) startExamEngine();
        startShell();
      } else {
        onMessage('CMD_START', async () => {
          void runWholePage();
          return { ok: true };
        });
        onMessage('CMD_STOP', async () => {
          stopWholePage();
          return { ok: true };
        });
        onMessage('CMD_RETRY', async () => {
          void runWholePage();
          return { ok: true };
        });
        onMessage('CMD_SINGLE', async () => solveCurrentQuestion());
        void sendToBackground('WORK_HELLO', { mode: 'structured-whole', hasQuestions: true }).catch(() => {});
      }
      return;
    }

    // 4. 旧版作业页或普通顶层页
    const role = detectRole();
    if (role === 'work' || role === 'both') startEngine();
    if (role === 'shell' || role === 'both') startShell();
    if (!isTop && role === 'none' && !/\/knowledge\/cards|\/ananas\/modules\/work\b/i.test(location.href)) {
      const announceLateQuiz = () => {
        if (!document.querySelector('.TiMu, .questionLi, .CeYan')) return false;
        const structured = isExamStylePage();
        onMessage('CMD_START', async () => {
          void runWholePage();
          return { ok: true };
        });
        onMessage('CMD_STOP', async () => {
          stopWholePage();
          return { ok: true };
        });
        onMessage('CMD_RETRY', async () => {
          void runWholePage();
          return { ok: true };
        });
        onMessage('CMD_SINGLE', async () => solveCurrentQuestion());
        void sendToBackground('WORK_HELLO', {
          mode: structured ? 'structured-whole' : 'legacy',
          hasQuestions: true,
        }).catch(() => {});
        return true;
      };
      if (!announceLateQuiz() && document.documentElement) {
        const obs = new MutationObserver(() => {
          if (announceLateQuiz()) obs.disconnect();
        });
        obs.observe(document.documentElement, { childList: true, subtree: true });
      }
    }
  },
});
