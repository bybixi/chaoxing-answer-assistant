import { withRenderedImages } from './parse/images';
import { sendToBackground, onMessage } from '../../shared/messaging';
import { getSettings } from '../../shared/storage';
import { Scheduler, type TaskInput } from '../../scheduler';
import { TYPE_PRIORITY } from '../../shared/constants';
import type {
  Answer,
  ParsedQuestion,
  Question,
  SolveResult,
} from '../../shared/types/question';
import type { RunState } from '../../shared/types/messages';
import { watchForQuestions } from './watcher';
import { parseAllQuestions } from './parse';
import { fillAnswer } from './fill';
import { isExamStylePage } from './parse/exam';
import { readGrade, submitted } from './chapterScore';
import { runWholePage, stopWholePage } from './wholePage';
import { solveCurrentQuestion } from './single';

/** 判断当前是否为已提交/已批阅的只读查看页，避免 autoRun 在结果页误触发重跑并把浮球覆盖为「未填入」 */
export function isReadOnlyReviewPage(): boolean {
  if (/selectWorkQuestionYiPiYue|\/mooc2\/work\/view\b|\/work\/view\b/i.test(location.pathname)) {
    return true;
  }
  const hasSubmit = Boolean(
    document.querySelector('input[type=submit], button[type=submit]') ||
    Array.from(document.querySelectorAll<HTMLElement>('a, button, [role=button], span[onclick], div[onclick]')).some(
      (el) => /^(提交|提交作业|提交本次作业|提交答案|交卷|提交测验|提交测试|提交练习)$/.test((el.innerText || '').replace(/\s/g, '')),
    ),
  );
  if (hasSubmit) return false;
  const text = document.body?.innerText || '';
  return submitted(text) || Boolean(readGrade(text));
}

/**
 * 引擎（work frame）：侦测 → 抓题 → 调度求解 → 回填 → 广播状态。
 *
 * 若页面在文档就绪后异步渲染出了新版结构化 DOM（isExamStylePage），
 * 立即将控制权转交给 runWholePage / stopWholePage，避免旧选择器把整卷当成 1 道题。
 */
export function startEngine(): void {
  if (isExamStylePage()) return;

  const state: RunState = {
    active: false,
    phase: 'idle',
    cursor: 0,
    total: 0,
    done: 0,
    empty: 0,
    failed: 0,
  };

  /** questionId → 本地解析结果（含 DOM 引用，绝不进消息） */
  const local = new Map<string, ParsedQuestion>();
  let scheduler: Scheduler<SolveResult> | null = null;
  let lastQuestions: Question[] = [];
  let cancelled = false;
  let starting = false;

  const broadcast = () => {
    void sendToBackground('ENGINE_STATE', { ...state }).catch(() => {});
  };

  const runOnce = async () => {
    if (starting || scheduler) return;
    cancelled = false;
    // 若动态异步加载后变成了结构化页，直接切换走新版整卷就地作答
    if (isExamStylePage()) {
      await runWholePage();
      return;
    }
    starting = true;
    const s = await getSettings().finally(() => { starting = false; });
    if (cancelled) return;
    if (!s.enabled) {
      state.phase = 'stopped';
      state.active = false;
      state.message = '插件已暂停（设置里可开启）';
      broadcast();
      return;
    }

    // 始终重新采集 DOM，避免复用 SPA 换页后失效的旧节点引用
    const questions = collectNow();
    if (!questions.length) {
      state.phase = 'error';
      state.active = false;
      state.total = 0;
      state.message = '本页面没解析到题目（旧版选择器可能不匹配，或本 frame 不是承题 frame）';
      broadcast();
      return;
    }

    state.phase = 'solve';
    state.active = true;
    state.total = questions.length;
    state.done = 0;
    state.empty = 0;
    state.failed = 0;
    broadcast();

    scheduler = new Scheduler<SolveResult>({
      concurrency: s.concurrency,
      minGapMs: s.minGapMs,
      maxGapMs: s.maxGapMs,
      maxPerMinute: s.maxPerMinute,
      retries: 1,
    });

    const tasks: TaskInput<SolveResult>[] = questions.map((q) => ({
      id: q.id,
      priority: TYPE_PRIORITY[q.type],
      run: () => sendToBackground('ANSWER_ONE', { question: local.has(q.id) ? withRenderedImages(q,local.get(q.id)!.element) : q }),
    }));

    await scheduler.run(tasks, {
      onTaskDone: async (id, result) => {
        if (cancelled) return;
        const parsed = local.get(id);
        if (!parsed) return;
        if (!result.answer) {
          state.empty += 1;
          state.message = result.reason;
        } else {
          const fill = await fillAnswer(parsed, result.answer as Answer);
          if (fill.ok) state.done += 1;
          else {
            state.failed += 1;
            state.message = fill.reason;
          }
        }
        broadcast();
      },
      onTaskFailed: (id, error) => {
        void id;
        state.failed += 1;
        state.message = error;
        broadcast();
      },
    });

    state.phase = scheduler.isStopped || cancelled ? 'stopped' : 'done';
    state.active = false;
    scheduler = null;
    // 注：调度器现在会 await 钩子，因此这里不再需要"补空"兜底 ——
    // 早期实现会在回填还在飞时把题补记成留空，导致最终统计错误。
    broadcast();
  };

  function collectNow(): Question[] {
    const parsed = parseAllQuestions();
    local.clear();
    for (const p of parsed) local.set(p.data.id, p);
    lastQuestions = parsed.map((p) => p.data);
    state.total = lastQuestions.length;
    return lastQuestions;
  }

  // ── 浮球指令（SW 转发下来） ──
  onMessage('CMD_START', async () => {
    void runOnce();
    return { ok: true };
  });
  onMessage('CMD_STOP', async () => {
    cancelled = true;
    stopWholePage();
    scheduler?.stop();
    state.phase = 'stopped';
    state.active = false;
    state.message = '已停止';
    broadcast();
    return { ok: true };
  });
  onMessage('CMD_RETRY', async () => {
    void runOnce();
    return { ok: true };
  });
  onMessage('CMD_SINGLE', async () => solveCurrentQuestion());
  onMessage('QUERY_STATE', async () => ({ state: { ...state } }));

  // ── 侦测 ──
  void sendToBackground('WORK_HELLO', {
    mode: 'legacy',
    hasQuestions: Boolean(document.querySelector('.TiMu, .questionLi')),
  }).catch(() => {});
  const signal = { stopped: false };
  watchForQuestions(
    () => {
      if (scheduler || starting || cancelled || isReadOnlyReviewPage()) return;
      if (isExamStylePage()) {
        void getSettings().then((s) => {
          if (!cancelled && !isReadOnlyReviewPage() && s.autoRun && s.enabled) void runWholePage();
        });
        return;
      }
      collectNow();
      broadcast();
      void getSettings().then((s) => {
        if (!cancelled && !isReadOnlyReviewPage() && s.autoRun && s.enabled) void runOnce();
      });
    },
    signal,
  );
}
