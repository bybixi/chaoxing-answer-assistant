import { sendToBackground, onMessage } from '../../shared/messaging';
import type { Answer, ParsedQuestion, Question } from '../../shared/types/question';
import { isExamPage, listQuestionRefs, parseCurrentExamQuestion } from './parse/exam';
import { fillExamChoice } from './fill/exam';
import { fillBlanks } from './fill/input';
import { fillUEditor } from './fill/ueditor';

/**
 * 新版考试页「无状态工人」（配合 SW 指挥所，见 background.ts）。
 *
 * 关键事实：考试页每切一题就整页跳转（getTheQuestionByStart → location.href=&start=N），
 * 本文件每次页面加载都会重新执行一遍。所以这里**不持有任何跨题状态**：
 *   - 收到 PARSE → 解析当前题 → 上报 → 按 SW 指令切下一题（本页面随之销毁）
 *   - 收到 FILL  → 取答案 → 回填 + 读回校验 → 上报结果 → 由 FILL_RESULT 返回的 goto 决定是否切下一题
 * 循环靠「页面刷新 + SW 续命」自然推进。
 */
export function startExamEngine(): void {
  if (!isExamPage()) return;

  /**
   * 防重入：页面加载慢时，SW 的 HELLO 补发与上一步遗留可能双发 PARSE/FILL，
   * 导致双跳转、navCount 虚高、计数错乱。处理中就忽略新指令。
   */
  let busyRun: string | undefined;

  // 报到；若 SW 侧 run 进行中，会立刻收到 WORK_STEP（跨导航续命）
  void sendToBackground('WORK_HELLO', { mode: 'exam-paged' }).catch(() => {});

  onMessage('WORK_STEP', async (cmd) => {
    if (busyRun === cmd.runId) return { ok: true };
    busyRun = cmd.runId;
    try {
      if (cmd.cmd === 'PARSE') await doParse(cmd.cursor, cmd.runId);
      else if (cmd.cmd === 'FILL') await doFill(cmd.cursor, cmd.runId);
    } finally {
      // 正常路径下本页面即将被导航销毁；导航失败时才会走到这里，恢复可接受新指令
      if (busyRun === cmd.runId) busyRun = undefined;
    }
    return { ok: true };
  });

  // ── 工具 ──

  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  /** 等当前题渲染完成（刚导航完时 DOM 可能还没就绪） */
  async function currentEl(): Promise<HTMLElement | null> {
    for (let i = 0; i < 30; i++) {
      const el = document.querySelector<HTMLElement>('.questionLi[data]');
      if (el?.querySelector('.mark_name')) return el;
      await sleep(150);
    }
    return null;
  }

  /**
   * 切到答题卡上的第 index 题（调用后整页跳转，本上下文即将销毁）。
   * ★ 只有 li.click() 一条路可走：内容脚本跑在 isolated world。
   * 答题卡缺项时通过 NAV_ERROR 上报（无论是采集还是回填阶段都能立刻终止报错）。
   */
  async function navigateTo(index: number, phase: 'collect' | 'fill', runId: string): Promise<void> {
    if (busyRun !== runId) return;
    const target = listQuestionRefs()[index];
    const li = target && Array.from(document.querySelectorAll<HTMLElement>('li[data-asq]'))
      .find(item => item.getAttribute('data-asq') === target.qid);
    if (!li) {
      await sendToBackground('NAV_ERROR', {
        runId, phase,
        index,
        reason: `答题卡上找不到第 ${index + 1} 项，无法切题（当前题未处理）`,
      }).catch(() => {});
      return;
    }
    li.click();
  }

  /** 解析失败也要上报占位题，否则 collect 循环会卡死在 cursor 不动 */
  function placeholder(qid: string, cursor: number): Question {
    return {
      id: qid || `unknown_${cursor}`,
      index: cursor + 1,
      type: 'unknown',
      stem: '',
      imgUrls: [],
      options: [],
      blankCount: 0,
    };
  }

  /** 答题卡上当前题的实际位置（li.current 的下标）—— 不依赖从第 1 题开始 */
  function currentPaperIndex(qid: string, fallback: number): number {
    const refs = listQuestionRefs();
    const current = document.querySelector('li.current[data-asq]')?.getAttribute('data-asq');
    const index = refs.findIndex(r => r.qid === (current || qid));
    return index >= 0 ? index : fallback;
  }

  // ── 第一步：解析当前题并上报 ──
  async function doParse(cursor: number, runId: string): Promise<void> {
    const el = await currentEl();
    const totalInPaper = listQuestionRefs().length;
    const qid = el?.getAttribute('data') ?? '';
    const paperIndex = currentPaperIndex(qid, cursor);
    const parsed: ParsedQuestion | null = el ? parseCurrentExamQuestion({ qid, index: paperIndex }, el) : null;

    const res = await sendToBackground('QUESTION_PARSED', {
      runId, question: parsed?.data ?? placeholder(qid, paperIndex),
      totalInPaper,
      paperIndex,
    }).catch(() => ({ goto: null as number | null }));

    if (res.goto != null) await navigateTo(res.goto, 'collect', runId);
    // goto == null：采集结束，SW 自己进入 solve 阶段
  }

  // ── 第二步：回填当前题 ──
  async function doFill(cursor: number, runId: string): Promise<void> {
    const el = await currentEl();
    if (!el) {
      const res = await sendToBackground('FILL_RESULT', {
        runId, qid: `unknown_${cursor}`,
        paperIndex: cursor,
        kind: 'failed',
        reason: '题目容器未渲染',
      }).catch(() => ({ ok: true as const, goto: null as number | null }));
      if (res.goto != null) await navigateTo(res.goto, 'fill', runId);
      return;
    }
    const qid = el.getAttribute('data') ?? '';
    const paperIndex = currentPaperIndex(qid, cursor);
    const req = await sendToBackground('FILL_REQUEST', { runId, qid, paperIndex }).catch(() => ({
      answer: null as null,
      reason: '通信失败',
      goto: null as number | null,
    }));

    let kind: 'filled' | 'empty' | 'failed' = 'empty';
    let reason: string | undefined = req.reason;

    if (busyRun !== runId) return;
    if (req.answer) {
      const parsed = parseCurrentExamQuestion({ qid, index: paperIndex }, el);
      if (parsed) {
        const r = await fillOne(parsed, req.answer as Answer);
        kind = r.ok ? 'filled' : 'failed';
        reason = r.reason;
      } else {
        kind = 'failed';
        reason = '回填阶段解析失败';
      }
    }

    const res = await sendToBackground('FILL_RESULT', {
      runId, qid,
      paperIndex,
      kind,
      reason,
    }).catch(() => ({ ok: true as const, goto: null as number | null }));

    if (res.goto != null) await navigateTo(res.goto, 'fill', runId);
  }

  async function fillOne(parsed: ParsedQuestion, answer: Answer) {
    switch (parsed.data.type) {
      case 'single':
      case 'judge':
      case 'multiple':
        return await fillExamChoice(parsed, answer.selections ?? []);
      case 'blank':
        return await fillBlanks(parsed, answer.blanks ?? []);
      case 'short':
        return await fillUEditor(parsed, answer.essay ?? '');
      default:
        return { ok: false as const, reason: '特殊题型暂不支持，已跳过' };
    }
  }
}
