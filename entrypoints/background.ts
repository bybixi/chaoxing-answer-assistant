import { browser, storage } from '#imports';
import { defineBackground } from '#imports';
import { createRouter, onMessage, sendToFrame } from '../shared/messaging';
import { solveQuestion, testConnection } from '../shared/ai/client';
import { Scheduler } from '../scheduler';
import { TYPE_PRIORITY } from '../shared/constants';
import { getSettings } from '../shared/storage';
import type {
  RunState,
  VideoCmd,
  VideoState,
  WorkCmd,
  WorkMode,
} from '../shared/types/messages';
import type { Question, SolveResult } from '../shared/types/question';

/**
 * Service Worker 入口 = 考试页运行的"指挥所"。
 *
 * 为什么指挥所必须在这里：新版考试页每切一题就整页跳转（getTheQuestionByStart
 * → submitForm → location.href = ...&start=N），内容脚本随文档销毁。
 * SW 不受页面导航影响，由它持有全部运行状态并驱动三段式流程：
 *
 *   collect（逐题采集）→ solve（并发求解）→ fill（逐题回填）
 *
 * 铁律：所有 onMessage 监听器顶层同步注册（SW 内只有一个 runtime.onMessage 监听器）。
 */

/** 需要跨 SW 重启存活的最小状态（Map/Set 不能直接存，序列化成数组） */
interface PersistedRun {
  state: RunState;
  tabId: number | null;
  order: string[];
  navCount: number;
  fillCount: number;
  filledQids: string[];
  questions: Question[];
  answers: [string, SolveResult][];
}

export default defineBackground(() => {
  /**
   * SW 空闲 30 秒即被回收 —— 用 session 区持久化：SW 重启可恢复，浏览器关闭自动清空。
   */
  const runItem = storage.defineItem<PersistedRun | null>('session:run', {
    fallback: null,
  });

  // tabId → { frameId, mode }（内容脚本每次加载都 WORK_HELLO 报到）
  const workFrames = new Map<number, { frameId: number; mode: WorkMode }>();

  interface TabVideoSession {
    initialized: boolean;
    active: boolean;
    rate: number;
    muted: boolean;
    autoNext: boolean;
    completedCount: number;
    activeFrameId: number | null;
    frames: Map<number, { finished: boolean; hasVideo: boolean }>;
    lastState: VideoState | null;
  }
  const videoSessions = new Map<number, TabVideoSession>();

  const getVideoSession = (tabId: number): TabVideoSession => {
    let s = videoSessions.get(tabId);
    if (!s) {
      s = {
        initialized: false,
        active: false,
        rate: 1.5,
        muted: true,
        autoNext: true,
        completedCount: 0,
        activeFrameId: null,
        frames: new Map(),
        lastState: null,
      };
      videoSessions.set(tabId, s);
    }
    return s;
  };

  const broadcastVideoState = async (tabId: number, state: VideoState) => {
    const session = getVideoSession(tabId);
    session.lastState = state;
    await browser.tabs
      .sendMessage(tabId, { __zhida: true, type: 'VIDEO_STATE', payload: state }, { frameId: 0 })
      .catch(() => {});
  };

  browser.tabs?.onRemoved?.addListener((tabId) => {
    workFrames.delete(tabId);
    videoSessions.delete(tabId);
  });

  // ────────────────── 运行状态（SW 内存，导航免疫） ──────────────────
  const run: RunState & {
    order: string[];
    navCount: number;
    fillCount: number;
    /** 本轮运行绑定的标签页：多标签页时防止互相抢指令 */
    tabId: number | null;
  } = {
    active: false,
    phase: 'idle',
    cursor: 0,
    total: 0,
    done: 0,
    empty: 0,
    failed: 0,
    message: '',
    notes: [],
    order: [],
    navCount: 0,
    fillCount: 0,
    tabId: null,
  };

  /** 最近报到的 tab（用于非运行期的广播） */
  let activeTabId: number | null = null;

  const addNote = (note: string) => {
    run.notes = [note, ...(run.notes ?? [])].slice(0, 6);
  };
  const questions = new Map<string, Question>();
  const answers = new Map<string, SolveResult>();
  const filledQids = new Set<string>();
  let scheduler: Scheduler<SolveResult> | null = null;
  let solving = false;

  /** 广播目标：运行期只认 run.tabId，否则用最近报到的 tab */
  const targetTabId = (): number | null => (run.active ? run.tabId : activeTabId);

  const snapshot = (): RunState => ({
    active: run.active,
    phase: run.phase,
    cursor: run.cursor,
    total: run.total,
    done: run.done,
    empty: run.empty,
    failed: run.failed,
    message: run.message,
    notes: run.notes ?? [],
  });

  /** 把当前运行状态写入 session 区（失败不影响运行，只是失去续命能力） */
  const persistRun = async () => {
    try {
      await runItem.setValue({
        state: snapshot(),
        tabId: run.tabId,
        order: run.order,
        navCount: run.navCount,
        fillCount: run.fillCount,
        filledQids: [...filledQids],
        questions: [...questions.values()],
        answers: [...answers.entries()],
      });
    } catch {
      /* 忽略 */
    }
  };

  const broadcast = async (explicitTabId?: number | null) => {
    await persistRun(); // 每次状态变化顺带持久化
    const tabId = explicitTabId !== undefined ? explicitTabId : targetTabId();
    if (tabId == null) return;
    await browser.tabs
      .sendMessage(
        tabId,
        { __zhida: true, type: 'ENGINE_STATE', payload: snapshot() },
        { frameId: 0 },
      )
      .catch(() => { /* 目标页可能正在导航，忽略；下个页面加载会 QUERY_STATE */ });
  };

  /** 给工人下发一步指令；页面若正巧在导航会发送失败，等它重新 WORK_HELLO 再派 */
  const sendWork = async (cmd: WorkCmd) => {
    const tabId = run.tabId;
    if (tabId == null) return;
    await sendToFrame(tabId, 0, 'WORK_STEP', cmd).catch(() => { /* 导航中，等 HELLO */ });
  };

  const startRun = async (tabId: number | null) => {
    questions.clear();
    answers.clear();
    filledQids.clear();
    run.active = true;
    run.tabId = tabId; // ★ 绑定发起者，其它标签页的 HELLO/回包一律不参与本轮
    run.phase = 'collect';
    run.cursor = 0;
    run.total = 0;
    run.done = 0;
    run.empty = 0;
    run.failed = 0;
    run.order = [];
    run.navCount = 0;
    run.fillCount = 0;
    run.notes = [];
    run.message = '开始遍历整卷…';
    await broadcast();
    await sendWork({ cmd: 'PARSE', cursor: 0 });
  };

  const stopRun = async () => {
    const stopTabId = run.tabId ?? activeTabId;
    run.active = false;
    run.phase = 'stopped';
    run.message = '已停止';
    scheduler?.stop();
    scheduler = null;
    run.tabId = null;
    await broadcast(stopTabId);
  };

  /** 全部采集完成后：并发求解 → 进入回填阶段（支持 SW 重启后幂等续算 + 20s 心跳保活） */
  const solveAll = async () => {
    if (solving || !run.active) return;
    solving = true;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    try {
      run.phase = 'solve';
      const allList = run.order.map((qid) => questions.get(qid)!).filter(Boolean);
      const pending = allList.filter((q) => !answers.has(q.id));
      run.cursor = answers.size;
      run.message = `并发求解中（${answers.size}/${allList.length}）…`;
      await broadcast();

      if (pending.length > 0) {
        const startedAt = Date.now();
        // ★ MV3 SW 空闲 30 秒会被回收（挂起中的 fetch 不算活跃事件）：
        //   每 20 秒触发一次扩展 API 心跳 + 刷新已等待秒数，保活并防止用户误以为卡死。
        heartbeat = setInterval(() => {
          void browser.runtime.getPlatformInfo?.().catch(() => {});
          if (run.active && run.phase === 'solve') {
            const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
            run.cursor = answers.size;
            run.message = `并发求解中（${answers.size}/${allList.length} · 已等待 ${elapsedSec}s）…`;
            void broadcast();
          }
        }, 20_000);

        const s = await getSettings();
        // ★ retries 设 0：solveQuestion 内部已经通过 requestWithRetry 按 s.retries 做过退避重试，避免双重重试叠加
        scheduler = new Scheduler<SolveResult>({
          concurrency: s.concurrency,
          minGapMs: s.minGapMs,
          maxGapMs: s.maxGapMs,
          maxPerMinute: s.maxPerMinute,
          retries: 0,
        });

        const realTasks = pending.map((q) => ({
          id: q.id,
          priority: TYPE_PRIORITY[q.type],
          run: () => solveQuestion(q),
        }));

        await scheduler.run(realTasks, {
          onTaskDone: async (id, result) => {
            answers.set(id, result);
            const q = questions.get(id);
            if (!result.answer) {
              addNote(`第${q?.index ?? '?'}题留空：${result.reason ?? '无答案'}`);
            } else if (result.note) {
              addNote(`第${q?.index ?? '?'}题：${result.note}`);
            }
            if (run.active && run.phase === 'solve') {
              run.cursor = answers.size;
              run.message = `并发求解中（${answers.size}/${allList.length}）…`;
              await broadcast();
            }
          },
          onTaskFailed: async (id, error) => {
            answers.set(id, { answer: null, reason: error });
            const q = questions.get(id);
            addNote(`第${q?.index ?? '?'}题求解失败：${error}`);
            run.failed += 1;
            if (run.active && run.phase === 'solve') {
              run.cursor = answers.size;
              run.message = `并发求解中（${answers.size}/${allList.length}）：${error}`;
              await broadcast();
            }
          },
        });
        scheduler = null;
      }

      if (!run.active) return; // 期间被 stop
      filledQids.clear();
      run.phase = 'fill';
      run.cursor = 0;
      run.fillCount = 0;
      run.done = 0;
      run.empty = 0;
      run.failed = 0;
      run.message = '开始逐题回填…';
      await broadcast();
      await sendWork({ cmd: 'FILL', cursor: 0 });
    } finally {
      if (heartbeat !== undefined) clearInterval(heartbeat);
      solving = false;
    }
  };

  // ────────────────── 消息处理 ──────────────────

  /**
   * SW 重启续命：把上次持久化的运行状态读回来。
   * 监听器仍是**同步注册**（铁律），恢复是异步的 —— 所有读取/修改状态的处理器都先 await restorePromise。
   */
  const restorePromise = (async () => {
    try {
      const saved = await runItem.getValue();
      if (!saved?.state?.active) return;
      questions.clear();
      answers.clear();
      filledQids.clear();
      for (const q of saved.questions ?? []) questions.set(q.id, q);
      for (const [k, v] of saved.answers ?? []) answers.set(k, v);
      for (const qid of saved.filledQids ?? []) filledQids.add(qid);
      Object.assign(run, saved.state, {
        tabId: saved.tabId,
        order: saved.order ?? [],
        navCount: saved.navCount ?? 0,
        fillCount: saved.fillCount ?? filledQids.size,
      });
      run.message = `${run.message ?? ''}（SW 重启后已恢复）`.trim();

      // ★ 防止 SW 在 solve 阶段被 30s 回收后永久死锁：自动续跑未解完的题目
      if (run.active && run.phase === 'solve') {
        queueMicrotask(() => {
          void solveAll();
        });
      }
    } catch {
      /* 读不到就当没有历史状态 */
    }
  })();

  onMessage('WORK_HELLO', async (payload, sender) => {
    await restorePromise; // 等状态恢复完成再判断要不要续跑
    const s = sender as { tab?: { id?: number }; frameId?: number };
    const tabId = s.tab?.id ?? null;
    if (tabId != null) {
      const mode: WorkMode = (payload && typeof payload === 'object' && payload.mode) || 'legacy';
      const frameId = s.frameId ?? 0;
      const existing = workFrames.get(tabId);
      // 同 tab 多 frame 时，优先保留真正的答题子 frame，避免被空 frame 覆盖
      if (!existing || frameId !== 0 || existing.frameId === 0) {
        workFrames.set(tabId, { frameId, mode });
      }
      activeTabId = tabId;
    }
    // 跨导航续命：**只认本轮绑定的标签页**，否则另一个学习通标签页会把流程带偏
    if (run.active && run.tabId != null && tabId === run.tabId) {
      if (run.phase === 'collect') await sendWork({ cmd: 'PARSE', cursor: run.cursor });
      else if (run.phase === 'fill') await sendWork({ cmd: 'FILL', cursor: run.cursor });
    }
    return { ok: true };
  });

  const busyTabs = new Set<number>();
  browser.tabs.onRemoved.addListener(id => busyTabs.delete(id));
  onMessage('ENGINE_STATE', async (state, sender) => {
    const tab = (sender as {tab?:{id?:number}}).tab?.id;
    if (tab != null) {
      if (state.active) busyTabs.add(tab);
      else busyTabs.delete(tab);
    }
    // 内容脚本 → 顶层 frame 的转发（整卷/旧版作业页路径用）
    const s = sender as { tab?: { id?: number } };
    if (s.tab?.id != null) {
      await browser.tabs
        .sendMessage(s.tab.id, { __zhida: true, type: 'ENGINE_STATE', payload: state }, { frameId: 0 })
        .catch(() => {});
    }
    return { ok: true };
  });

  onMessage('RUN_CMD', async (cmd, sender) => {
    await restorePromise;
    const tabId = (sender as { tab?: { id?: number } }).tab?.id ?? null;
    if (cmd === 'stop') {
      await stopRun();
      return { ok: true };
    }
    // start / retry：运行中直接忽略 —— 防止重置状态腰斩正在跑的流程
    if (run.active) return { ok: true };
    await startRun(tabId);
    return { ok: true };
  });

  onMessage('QUERY_STATE', async () => {
    await restorePromise;
    return { state: snapshot() };
  });

  // 单题模式：只求解并把结果返回给发起方（绝不覆盖 SW 全局 ENGINE_STATE，避免整卷模式闪烁归零）
  onMessage('SINGLE_SOLVE', async ({ question }) => {
    return await solveQuestion(question);
  });

  onMessage('TEST_CONNECTION', async (override) => {
    return await testConnection(override ?? undefined);
  });

  onMessage('OPEN_OPTIONS', async () => {
    await browser.runtime.openOptionsPage();
    return { ok: true };
  });

  /* ── 视频连播与章节推进协调 ── */

  const startNextVideoFrame = async (tabId: number, session: TabVideoSession): Promise<boolean> => {
    for (const [fid, info] of session.frames.entries()) {
      if (!info.finished && info.hasVideo) {
        session.activeFrameId = fid;
        try {
          await sendToFrame(tabId, fid, 'VIDEO_CMD', {
            action: 'start',
            rate: session.rate,
            muted: session.muted,
          });
          return true;
        } catch {
          session.frames.delete(fid);
        }
      }
    }
    // 兜底：若存在未标记 finished 但尚未探测到 hasVideo 的视频帧
    for (const [fid, info] of session.frames.entries()) {
      if (!info.finished) {
        session.activeFrameId = fid;
        try {
          await sendToFrame(tabId, fid, 'VIDEO_CMD', {
            action: 'start',
            rate: session.rate,
            muted: session.muted,
          });
          return true;
        } catch {
          session.frames.delete(fid);
        }
      }
    }
    session.activeFrameId = null;
    return false;
  };

  onMessage('VIDEO_HELLO', async (payload, sender) => {
    const s = sender as { tab?: { id?: number }; frameId?: number };
    const tabId = s.tab?.id;
    const frameId = s.frameId;
    if (tabId == null || frameId == null) return { ok: true };

    const session = getVideoSession(tabId);
    if (!session.initialized) {
      const cfg = await getSettings();
      session.initialized = true;
      session.rate = cfg.videoRate;
      session.muted = cfg.videoMuted;
      session.autoNext = cfg.videoAutoNext;
      if (cfg.enabled && cfg.videoAutoStart) session.active = true;
    }

    const finished = Boolean(payload?.alreadyFinished);
    const hasVideo = Boolean(payload?.hasVideo);
    session.frames.set(frameId, { finished, hasVideo });

    const shouldActivate =
      session.active &&
      !finished &&
      (session.activeFrameId == null ||
        session.activeFrameId === frameId ||
        !session.frames.has(session.activeFrameId));

    if (shouldActivate) {
      session.activeFrameId = frameId;
      await sendToFrame(tabId, frameId, 'VIDEO_CMD', {
        action: 'start',
        rate: session.rate,
        muted: session.muted,
      }).catch(() => {});
    } else if (session.lastState) {
      await broadcastVideoState(tabId, {
        ...session.lastState,
        videoCountOnPage: session.frames.size,
      });
    } else {
      await broadcastVideoState(tabId, {
        active: session.active,
        hasVideo: [...session.frames.values()].some((f) => f.hasVideo),
        playing: false,
        paused: true,
        ended: false,
        currentTime: 0,
        duration: 0,
        rate: session.rate,
        muted: session.muted,
        completedCount: session.completedCount,
        videoCountOnPage: session.frames.size,
        message: finished ? '当前任务点已完成' : '检测到课程视频，点击「开始连播」',
      });
    }
    return { ok: true };
  });

  onMessage('VIDEO_CMD', async (cmd: VideoCmd, sender) => {
    const tabId = (sender as { tab?: { id?: number } }).tab?.id;
    if (tabId == null) return { ok: true };
    const session = getVideoSession(tabId);

    if (cmd.action === 'start') {
      const cfg = await getSettings();
      if (!cfg.enabled) {
        await broadcastVideoState(tabId, {
          active: false,
          hasVideo: session.frames.size > 0,
          playing: false,
          paused: true,
          ended: false,
          currentTime: session.lastState?.currentTime ?? 0,
          duration: session.lastState?.duration ?? 0,
          rate: session.rate,
          muted: session.muted,
          completedCount: session.completedCount,
          videoCountOnPage: session.frames.size,
          message: '插件总开关已暂停（设置页可开启）',
        });
        return { ok: true };
      }
      if (!session.initialized) {
        session.initialized = true;
        session.rate = cfg.videoRate;
        session.muted = cfg.videoMuted;
      }
      session.autoNext = cmd.mixed || cfg.videoAutoNext;
      if (typeof cmd.rate === 'number') session.rate = cmd.rate;
      if (typeof cmd.muted === 'boolean') session.muted = cmd.muted;
      session.active = true;

      const started = await startNextVideoFrame(tabId, session);
      if (!started && session.frames.size > 0) {
        // 本页视频都已完成但用户手动点了开始：重播第一个视频
        const firstId = [...session.frames.keys()][0];
        session.activeFrameId = firstId;
        await sendToFrame(tabId, firstId, 'VIDEO_CMD', {
          action: 'start',
          rate: session.rate,
          muted: session.muted,
        }).catch(() => {});
      } else if (!started) {
        session.active = !!cmd.mixed;
        await broadcastVideoState(tabId, {
          active: session.active,
          hasVideo: false,
          playing: false,
          paused: true,
          ended: false,
          currentTime: 0,
          duration: 0,
          rate: session.rate,
          muted: session.muted,
          completedCount: session.completedCount,
          videoCountOnPage: 0,
          message: cmd.mixed ? '等待下一任务点加载…' : '当前页面未检测到课程视频（请打开含视频的章节）',
        });
      }
      return { ok: true };
    }

    if (cmd.action === 'stop') {
      session.active = false;
      for (const fid of session.frames.keys()) {
        await sendToFrame(tabId, fid, 'VIDEO_CMD', { action: 'stop' }).catch(() => {});
      }
      if (session.lastState) {
        await broadcastVideoState(tabId, {
          ...session.lastState,
          active: false,
          playing: false,
          paused: true,
          message: '视频连播已停止',
        });
      }
      return { ok: true };
    }

    if (cmd.action === 'setRate') {
      session.rate = cmd.rate;
      for (const fid of session.frames.keys()) {
        await sendToFrame(tabId, fid, 'VIDEO_CMD', cmd).catch(() => {});
      }
      if (session.lastState) {
        await broadcastVideoState(tabId, { ...session.lastState, rate: cmd.rate });
      }
      return { ok: true };
    }

    if (cmd.action === 'setMute') {
      session.muted = cmd.muted;
      for (const fid of session.frames.keys()) {
        await sendToFrame(tabId, fid, 'VIDEO_CMD', cmd).catch(() => {});
      }
      if (session.lastState) {
        await broadcastVideoState(tabId, { ...session.lastState, muted: cmd.muted });
      }
      return { ok: true };
    }

    return { ok: true };
  });

  onMessage('VIDEO_STATE', async (state, sender) => {
    const tabId = (sender as { tab?: { id?: number } }).tab?.id;
    if (tabId == null) return { ok: true };
    const session = getVideoSession(tabId);
    if (state.warning) session.active = false;
    await broadcastVideoState(tabId, {
      ...state,
      active: session.active && !state.warning,
      completedCount: session.completedCount,
      videoCountOnPage: Math.max(1, session.frames.size),
    });
    return { ok: true };
  });

  onMessage('VIDEO_ENDED', async (_p, sender) => {
    const s = sender as { tab?: { id?: number }; frameId?: number };
    const tabId = s.tab?.id;
    const frameId = s.frameId;
    if (tabId == null || frameId == null) return { ok: true };

    const session = getVideoSession(tabId);
    const prev = session.frames.get(frameId);
    if (prev) prev.finished = true;
    session.completedCount += 1;
    session.activeFrameId = null;

    if (!session.active || !session.autoNext) {
      session.active = false;
      if (session.lastState) {
        await broadcastVideoState(tabId, {
          ...session.lastState,
          active: false,
          playing: false,
          ended: true,
          completedCount: session.completedCount,
          message: '本视频播放完成',
        });
      }
      return { ok: true };
    }

    // 1. 同页还有下一个未播视频 → 直接续播
    if (await startNextVideoFrame(tabId, session)) {
      await broadcastVideoState(tabId, {
        ...(session.lastState ?? {
          active: true,
          hasVideo: true,
          playing: false,
          paused: false,
          ended: false,
          currentTime: 0,
          duration: 0,
          rate: session.rate,
          muted: session.muted,
          videoCountOnPage: session.frames.size,
        }),
        active: true,
        completedCount: session.completedCount,
        message: '已开始播放本节下一个视频…',
      });
      return { ok: true };
    }

    // 2. 本页所有视频已播完 → 自动切下一任务点/章节
    session.frames.clear();
    const nav = await sendToFrame(tabId, 0, 'CHAPTER_NEXT', undefined).catch((err: unknown) => ({
      ok: false,
      message: `切节失败：${(err as Error).message}`,
      chapterTitle: undefined,
    }));

    if (!nav.ok) {
      session.active = false;
    }

    await broadcastVideoState(tabId, {
      active: nav.ok,
      hasVideo: false,
      playing: false,
      paused: true,
      ended: true,
      currentTime: 0,
      duration: 0,
      rate: session.rate,
      muted: session.muted,
      completedCount: session.completedCount,
      videoCountOnPage: 0,
      chapterTitle: nav.chapterTitle,
      message: nav.ok ? `${nav.message}，等待视频加载…` : nav.message,
      warning: nav.message.includes('验证') ? nav.message : undefined,
    });
    return { ok: true };
  });

  onMessage('CHAPTER_NEXT', async (_p, sender) => {
    const tabId = (sender as { tab?: { id?: number } }).tab?.id;
    if (tabId == null) return { ok: false, message: '未知标签页' };
    const session = getVideoSession(tabId);
    session.frames.clear();
    session.activeFrameId = null;
    try {
      return await sendToFrame(tabId, 0, 'CHAPTER_NEXT', undefined);
    } catch (err) {
      return { ok: false, message: `切节失败：${(err as Error).message}` };
    }
  });

  onMessage('QUERY_VIDEO_STATE', async (_p, sender) => {
    const tabId = (sender as { tab?: { id?: number } }).tab?.id;
    if (tabId == null) return { state: null };
    return { state: videoSessions.get(tabId)?.lastState ?? null };
  });

  onMessage('QUESTION_PARSED', async ({ question, totalInPaper, paperIndex }, sender) => {
    await restorePromise;
    if (!run.active || run.phase !== 'collect') return { goto: null };
    // 非本轮标签页的回包一律忽略（多标签页隔离）
    if ((sender as { tab?: { id?: number } }).tab?.id !== run.tabId) return { goto: null };
    run.total = Math.max(run.total, totalInPaper);
    run.cursor = paperIndex;
    if (!questions.has(question.id)) {
      questions.set(question.id, question);
      run.order[paperIndex] = question.id;
    }
    run.navCount += 1;
    run.message = `遍历整卷（${questions.size}/${run.total}）…`;
    await broadcast();

    // 采满 → 求解；导航次数超限（解析反复失败）→ 带着已采的强制进入求解
    if (questions.size >= run.total || run.navCount > run.total * 2 + 4) {
      if (questions.size < run.total) {
        run.message = `有 ${run.total - questions.size} 题始终解析失败，跳过`;
      }
      void solveAll();
      return { goto: null };
    }
    // 从当前位置向后走，走到卷尾就绕回第 1 题补采（用户可能不从第 1 题开始）
    const next = paperIndex + 1 < run.total ? paperIndex + 1 : 0;
    return { goto: next };
  });

  onMessage('FILL_REQUEST', async ({ qid, paperIndex }, sender) => {
    await restorePromise;
    if ((sender as { tab?: { id?: number } }).tab?.id !== run.tabId) {
      return { answer: null, reason: '非本轮标签页，已忽略', goto: null };
    }
    const result = answers.get(qid) ?? { answer: null, reason: '无求解结果' };
    run.cursor = paperIndex;
    // 跳转决策统一由 FILL_RESULT 作出，避免最后一题填完后多跳一次页
    return { answer: result.answer, reason: result.reason, goto: null };
  });

  onMessage('FILL_RESULT', async ({ qid, paperIndex, kind, reason }, sender) => {
    await restorePromise;
    if (!run.active || run.phase !== 'fill') return { ok: true, goto: null };
    if ((sender as { tab?: { id?: number } }).tab?.id !== run.tabId) return { ok: true, goto: null };

    const curIndex = paperIndex ?? run.cursor;
    run.cursor = curIndex;

    const dedupKey = qid || `idx_${curIndex}`;
    if (!filledQids.has(dedupKey)) {
      filledQids.add(dedupKey);
      run.fillCount = filledQids.size;
      if (kind === 'filled') run.done += 1;
      else if (kind === 'empty') run.empty += 1;
      else {
        run.failed += 1;
        if (reason) {
          run.message = reason;
          addNote(`第${curIndex + 1}题回填失败：${reason}`);
        }
      }
    }

    if (run.fillCount >= run.total) {
      const doneTabId = run.tabId;
      run.active = false;
      run.phase = 'done';
      run.message = `完成：已填 ${run.done}，留空 ${run.empty}，失败 ${run.failed}`;
      run.tabId = null; // 本轮结束，解除绑定
      await broadcast(doneTabId);
      return { ok: true, goto: null };
    }

    await broadcast();
    const goto = run.total > 0 ? (curIndex + 1) % run.total : null;
    return { ok: true, goto };
  });

  onMessage('NAV_ERROR', async ({ phase, reason }, sender) => {
    await restorePromise;
    if (!run.active) return { ok: true };
    if ((sender as { tab?: { id?: number } }).tab?.id !== run.tabId) return { ok: true };
    const errTabId = run.tabId;
    run.failed += 1;
    run.active = false;
    run.phase = 'error';
    run.message = reason;
    addNote(`${phase === 'collect' ? '采集' : '回填'}切题失败：${reason}`);
    run.tabId = null;
    await broadcast(errTabId);
    return { ok: true };
  });

  /* ── 整卷/嵌套 iframe 作业页（dowork / legacy）路径 ── */

  onMessage('ANSWER_ONE', async ({ question }) => {
    return await solveQuestion(question);
  });

  const forwardToWorkFrame = async <K extends 'CMD_START' | 'CMD_STOP' | 'CMD_RETRY' | 'CMD_SINGLE'>(
    tabId: number | undefined,
    type: K,
  ): Promise<K extends 'CMD_SINGLE' ? { ok: boolean; message: string } : { ok: true }> => {
    if (tabId == null) {
      return (type === 'CMD_SINGLE' ? { ok: false, message: '未知标签页' } : { ok: true }) as never;
    }
    const target = workFrames.get(tabId);
    if (!target) {
      console.warn(`[zhida] ${type}: 该标签页还没有任何 work frame 报到，指令未下发`);
      return (
        type === 'CMD_SINGLE'
          ? { ok: false, message: '未检测到答题子页面（请刷新后重试）' }
          : { ok: true }
      ) as never;
    }
    try {
      const res = await sendToFrame(tabId, target.frameId, type, undefined);
      return res as never;
    } catch (err) {
      console.warn(
        `[zhida] ${type} 下发到 frame ${target.frameId} 失败:`,
        (err as Error).message,
      );
      return (
        type === 'CMD_SINGLE'
          ? { ok: false, message: `子页面未响应：${(err as Error).message}` }
          : { ok: true }
      ) as never;
    }
  };

  onMessage('CHAPTER', async (payload, sender) => {
    const from = sender as { tab?: {id?: number; url?: string}; frameId?: number };
    const id = from.tab?.id;
    const frame = payload.frame ?? (id == null ? undefined : workFrames.get(id)?.frameId);
    if (id == null || from.frameId !== 0 || !frame || !from.tab?.url?.includes('/studentstudy'))
      throw Error('请进入章节测验，等待题目加载后再试');
    return { ...await sendToFrame(id, frame, 'CHAPTER', payload), frame };
  });

  onMessage('CMD_START', async (_p, sender) =>
    forwardToWorkFrame((sender as { tab?: { id?: number } }).tab?.id, 'CMD_START'),
  );
  onMessage('CMD_STOP', async (_p, sender) =>
    forwardToWorkFrame((sender as { tab?: { id?: number } }).tab?.id, 'CMD_STOP'),
  );
  onMessage('CMD_RETRY', async (_p, sender) =>
    forwardToWorkFrame((sender as { tab?: { id?: number } }).tab?.id, 'CMD_RETRY'),
  );
  onMessage('CMD_SINGLE', async (_p, sender) =>
    forwardToWorkFrame((sender as { tab?: { id?: number } }).tab?.id, 'CMD_SINGLE'),
  );

  // ★ 顶层同步注册唯一监听器；异步响应必须 return true
  browser.runtime.onMessage.addListener(createRouter());
  // Unpacked installs retain their ID and storage across runtime.reload().
  let checkedAt = 0;
  const busy = () => run.active || busyTabs.size > 0 || [...videoSessions.values()].some(s=>s.active);
  async function checkLocalUpdate() {
    if (Date.now()-checkedAt < 15000 || busy()) return;
    checkedAt = Date.now();
    try {
      await restorePromise;
      const current = browser.runtime.getManifest();
      const res = await fetch(new URL('manifest.json',browser.runtime.getURL('/options.html')),{cache:'no-store'});
      const next = await res.json();
      if (next.name !== current.name || !/^\d+(\.\d+){2}$/.test(next.version) ||
          current.version.localeCompare(next.version,'en',{numeric:true}) >= 0 || busy()) return;
      const saved = await browser.storage.local.get(['settings','theme']);
      await browser.storage.local.set({beforeLocalUpdate:{version:current.version,...saved}});
      if (!busy()) browser.runtime.reload();
    } catch { /* retry on the next extension event */ }
  }
  browser.runtime.onMessage.addListener(() => { void checkLocalUpdate(); });
  browser.runtime.onStartup.addListener(() => { void checkLocalUpdate(); });
  void checkLocalUpdate();

  // 工具栏图标：没有 popup，点一下直接打开设置页
  browser.action?.onClicked?.addListener(() => {
    void browser.runtime.openOptionsPage();
  });
});
