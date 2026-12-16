import { withRenderedImages } from './parse/images';
import { sendToBackground } from '../../shared/messaging';
import { Scheduler } from '../../scheduler';
import { TYPE_PRIORITY } from '../../shared/constants';
import { getSettings } from '../../shared/storage';
import type { RunState } from '../../shared/types/messages';
import type { ParsedQuestion, SolveResult } from '../../shared/types/question';
import { isExamStylePage, parseAllExamQuestions, countDeclaredQuestions } from './parse/exam';
import { parseAllQuestions } from './parse';
import { fillParsed } from './single';
import { materializeWholePage } from './materialize';

/**
 * 「整卷铺开」模式：题目全部渲染在同一个页面上，没有答题卡、不能逐题跳转
 * —— 那就**就地作答**，一道题都不用跳转。
 *
 * 注意：这里调用纯求解消息 `ANSWER_ONE`（而不是 `SINGLE_SOLVE`），
 * 状态广播全权由本模块经 `ENGINE_STATE` 推送给顶层浮球。
 */

let cancelled = false;
let running = false;
/** 当前正在跑的调度器：停止时必须真正 stop 掉，否则剩余任务会继续发请求 */
let activeScheduler: Scheduler<SolveResult> | null = null;

export function stopWholePage(): void {
  cancelled = true;
  activeScheduler?.stop();
}

export function isWholePageRunning(): boolean {
  return running;
}

export async function runWholePage(rethink = false): Promise<RunState | undefined> {
  if (running) return; // 连点保护
  running = true;
  cancelled = false;
  try {
    return await runWholePageInner(rethink);
  } finally {
    running = false;
    activeScheduler = null;
  }
}

async function runWholePageInner(rethink: boolean): Promise<RunState | undefined> {
  const s = await getSettings();
  if (!s.enabled) {
    await broadcast({
      active: false,
      phase: 'stopped',
      cursor: 0,
      total: 0,
      done: 0,
      empty: 0,
      failed: 0,
      message: '插件已暂停（设置里可开启）',
      notes: [],
    });
    return;
  }

  // ★ 先滚动催熟：整卷页的题目多为懒渲染，没滚到的部分 DOM 里不存在
  await broadcast({
    active: true,
    phase: 'solve',
    cursor: 0,
    total: 0,
    done: 0,
    empty: 0,
    failed: 0,
    message: '正在滚动加载整卷题目…',
    notes: [],
  });
  await materializeWholePage(8000, () => cancelled);

  if (cancelled) {
    await broadcast({
      active: false,
      phase: 'stopped',
      cursor: 0,
      total: 0,
      done: 0,
      empty: 0,
      failed: 0,
      message: '已停止',
      notes: [],
    });
    return;
  }

  const structured = isExamStylePage();
  const list: ParsedQuestion[] = structured ? parseAllExamQuestions() : parseAllQuestions();
  const declared = structured ? countDeclaredQuestions() : 0;

  if (!list.length) {
    await broadcast({
      active: false,
      phase: 'error',
      cursor: 0,
      total: 0,
      done: 0,
      empty: 0,
      failed: 0,
      message: '整卷模式：页面上没解析到题目（页面结构可能变了）',
      notes: [],
    });
    return;
  }

  const state: RunState = {
    active: true,
    phase: 'solve',
    cursor: 0,
    total: list.length,
    done: 0,
    empty: 0,
    failed: 0,
    message: `就地作答：解析到 ${list.length} 题，正在并发求解…`,
    notes: [],
  };
  if (declared > list.length) {
    state.notes = [
      `⚠️ 疑似漏题：只解析到 ${list.length} 题，侧栏显示共 ${declared} 题（可能是懒渲染未加载完）`,
    ];
  }

  const push = async (opts?: { message?: string; note?: string }) => {
    if (opts?.message) state.message = opts.message;
    if (opts?.note) state.notes = [opts.note, ...(state.notes ?? [])].slice(0, 6);
    state.cursor = state.done + state.empty + state.failed;
    await broadcast({ ...state, notes: [...(state.notes ?? [])] });
  };
  await push();
  if (cancelled) {
    state.active = false;
    state.phase = 'stopped';
    await push({message:'已停止'});
    return state;
  }

  // ★ retries=1（只对跨进程消息瞬断兜底一次），AI 网络重试已在 SW 的 solveQuestion 内完成
  const scheduler = new Scheduler<SolveResult>({
    concurrency: s.concurrency,
    minGapMs: s.minGapMs,
    maxGapMs: s.maxGapMs,
    maxPerMinute: s.maxPerMinute,
    retries: 1,
  });
  activeScheduler = scheduler;

  const byId = new Map(list.map((p) => [p.data.id, p]));
  const tasks = list.map((p) => ({
    id: p.data.id,
    priority: TYPE_PRIORITY[p.data.type],
    // 纯求解消息 ANSWER_ONE：不污染 SW 状态机与广播
    run: () => { const q = withRenderedImages(p.data,p.element); return sendToBackground('ANSWER_ONE', { question: rethink ? { ...q, stem: q.stem + '\n上轮整卷未满分，不代表本题错误。请独立重解，从定义出发逐项验证，检查反例、限定词和公式，按本轮选项顺序作答。' } : q }); },
  }));

  await scheduler.run(tasks, {
    onTaskDone: async (id, res) => {
      try {
        const p = byId.get(id);
        if (!p || cancelled) return;
        if (!res?.answer) {
          state.empty += 1;
          await push({ note: `第${p.data.index}题留空：${res?.reason ?? '模型未给出答案'}` });
          return;
        }
        const fill = await fillParsed(p, res.answer);
        if (fill.ok) {
          state.done += 1;
          await push({ note: res.note ? `第${p.data.index}题：${res.note}` : undefined });
        } else {
          state.failed += 1;
          await push({ note: `第${p.data.index}题回填失败：${fill.reason ?? '未知原因'}` });
        }
      } catch (err) {
        state.failed += 1;
        await push({
          note: `第${byId.get(id)?.data.index ?? '?'}题处理异常：${(err as Error).message}`,
        });
      }
    },
    onTaskFailed: async (id, err) => {
      try {
        const p = byId.get(id);
        state.failed += 1;
        await push({ note: `第${p?.data.index ?? '?'}题求解失败：${err}` });
      } catch {
        /* 忽略：保证不因钩子异常中断统计 */
      }
    },
  });

  state.active = false;
  state.phase = cancelled ? 'stopped' : 'done';
  await push({
    message: cancelled
      ? `已停止：已填 ${state.done}，留空 ${state.empty}，失败 ${state.failed}`
      : `就地作答完成：已填 ${state.done}，留空 ${state.empty}，失败 ${state.failed}` +
        (declared > list.length ? `（仅覆盖 ${list.length}/${declared} 题）` : ''),
  });
  return state;
}

/** 经 SW 转发给顶层 frame 的浮球（与逐题模式共用同一套界面） */
async function broadcast(state: RunState): Promise<void> {
  await sendToBackground('ENGINE_STATE', state).catch(() => { /* 无接收方时忽略 */ });
}
