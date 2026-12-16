import {createDiagnostics} from '../shared/diagnostics';
import {createCourseFlowStore, flowKey} from '../shared/courseFlowStore';
import {createPowerKeeper, createTabSleepGuard, type PowerApi, type TabsDiscardApi} from '../shared/keepAwake';
import { VideoSession, type VideoSnapshot } from '../shared/videoSession';
import { browser, storage } from '#imports';
import { defineBackground } from '#imports';
import { createRouter, onMessage, sendToFrame } from '../shared/messaging';
import { solveQuestion, testConnection } from '../shared/ai/client';
import { Scheduler } from '../scheduler';
import { TYPE_PRIORITY } from '../shared/constants';
import { getSettings } from '../shared/storage';
import type {
  RunState,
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
  runId: string;
  lastCollected: number;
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

  const diagnostics = createDiagnostics(browser.storage.local);
  const flow = createCourseFlowStore(browser.storage.session);
  const log = (event:string, detail='') => { void diagnostics.append(event,detail).catch(()=>{}); };
  onMessage('DIAGNOSTICS',async(action,sender)=>{
    if ((sender as {url?:string}).url?.split(/[?#]/)[0] !== browser.runtime.getURL('/options.html'))
      throw Error('只能在扩展设置页访问运行日志');
    if (action==='clear') await diagnostics.clear();
    return {entries:await diagnostics.list()};
  });

  // tabId → { frameId, mode }（内容脚本每次加载都 WORK_HELLO 报到）
  type WorkFrame = {frameId: number; mode: WorkMode; hasQuestions?: boolean; previous?: number[]};
  const workFrames = new Map<number, WorkFrame>();
  const frameKey = (id: number) => 'work-frame-' + id;
  async function workFrame(id: number) {
    if (workFrames.has(id)) return workFrames.get(id);
    const key = frameKey(id);
    const saved = await browser.storage.session.get(key).catch(() => ({} as Record<string, unknown>));
    return workFrames.get(id) ?? saved[key] as WorkFrame | undefined;
  }

  const videoSessions = new Map<number,VideoSession>();
  const mixedTabs = new Set<number>();
  const loading = new Map<number,{course:string; promise:Promise<VideoSession>}>();
  const pendingStarts = new Map<number,symbol>();
  const videoKey = (tabId:number) => 'video-session-'+tabId;
  const WATCHDOG_ALARM = 'zhida-watchdog';

  const tabGuard = createTabSleepGuard(browser.tabs as unknown as TabsDiscardApi);
  const activeCourseTabs = () => {
    const ids = new Set<number>(mixedTabs);
    for (const [id, session] of videoSessions) {
      if (session.active) ids.add(id);
    }
    return ids;
  };
  let alarmArmed = false;
  const syncWatchdogAlarm = (active: boolean) => {
    const alarms = (browser as unknown as {
      alarms?: {
        create?: (name: string, info: { periodInMinutes: number }) => void;
        clear?: (name: string) => Promise<boolean> | void;
      };
    }).alarms;
    if (!alarms) return;
    if (active && !alarmArmed) {
      alarmArmed = true;
      try {
        alarms.create?.(WATCHDOG_ALARM, { periodInMinutes: 0.5 });
      } catch {
        alarmArmed = false;
      }
    } else if (!active && alarmArmed) {
      alarmArmed = false;
      try {
        void Promise.resolve(alarms.clear?.(WATCHDOG_ALARM)).catch(() => {});
      } catch {
        /* 忽略 */
      }
    }
  };

  const powerKeeper = createPowerKeeper(
    (browser as unknown as { power?: PowerApi }).power,
    async () => {
      const ids = activeCourseTabs();
      void tabGuard.sync(ids);
      syncWatchdogAlarm(ids.size > 0);
      if (ids.size === 0) return false;
      const cfg = await getSettings();
      return Boolean(cfg.enabled && cfg.videoKeepAwake !== false);
    },
    (holding) => log('屏幕保活', holding ? '已开启防息屏' : '已释放防息屏'),
  );

  // Edge 效率模式 / 睡眠标签页会节流页面定时器，由浏览器原生 alarms 每 30 秒唤醒巡检。
  (browser as unknown as {
    alarms?: { onAlarm?: { addListener: (fn: (alarm: { name: string }) => void) => void } };
  }).alarms?.onAlarm?.addListener((alarm) => {
    if (alarm.name !== WATCHDOG_ALARM) return;
    void (async () => {
      const all = await browser.storage.session.get(null).catch(() => ({} as Record<string, unknown>));
      const tabIds = new Set<number>(activeCourseTabs());
      for (const [key, value] of Object.entries(all ?? {})) {
        const match = key.match(/^video-session-(\d+)$/);
        if (match && (value as VideoSnapshot | undefined)?.active) {
          tabIds.add(Number(match[1]));
        }
      }
      if (!tabIds.size) {
        await powerKeeper.sync();
        return;
      }
      for (const tabId of tabIds) {
        let session = videoSessions.get(tabId);
        if (!session) {
          const tab = await browser.tabs?.get?.(tabId).catch(() => null);
          if (!tab?.url) {
            mixedTabs.delete(tabId);
            tabGuard.forget(tabId);
            void browser.storage.session.remove([videoKey(tabId), frameKey(tabId), flowKey(tabId)]).catch(() => {});
            continue;
          }
          try {
            session = (await videoFor({ tab, frameId: 0 })).session;
          } catch {
            continue;
          }
        }
        if (session.active) await session.watchdog().catch(() => {});
      }
      await powerKeeper.sync();
    })();
  });

  browser.storage?.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes.settings) void powerKeeper.sync();
  });

  browser.tabs?.onRemoved?.addListener((tabId) => {
    workFrames.delete(tabId);
    mixedTabs.delete(tabId);
    tabGuard.forget(tabId);
    videoSessions.get(tabId)?.dispose();
    videoSessions.delete(tabId);
    loading.delete(tabId);
    pendingStarts.delete(tabId);
    void powerKeeper.sync();
    void browser.storage.session.remove([videoKey(tabId),frameKey(tabId),flowKey(tabId)]);
    void restorePromise.then(() => {
      if (run.active && run.tabId === tabId) return stopRun('运行页面已关闭');
    });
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

  let lastCollected = 0;
  let runId = '';
  type Source = {tab?:{id?:number;url?:string};frameId?:number};
  const ownsRun = (sender: unknown, token: string) => run.active && token === runId &&
    (sender as Source).tab?.id === run.tabId && !(sender as Source).frameId;

  const addNote = (note: string) => {
    run.notes = [note, ...(run.notes ?? [])].slice(0, 6);
  };
  const questions = new Map<string, Question>();
  const answers = new Map<string, SolveResult>();
  const filledQids = new Set<string>();
  let scheduler: Scheduler<SolveResult> | null = null;
  let solving: string | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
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
        runId, lastCollected,
        state: snapshot(),
        tabId: run.tabId,
        order: [...run.order],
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

  const broadcast = async () => {
    const token = runId;
    const tabId = run.tabId;
    await persistRun();
    if (tabId == null || token !== runId) return;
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
    await sendToFrame(tabId, 0, 'WORK_STEP', { ...cmd, runId }).catch(() => { /* 导航中，等 HELLO */ });
  };

  const startRun = async (tabId: number) => {
    const token = runId = crypto.randomUUID();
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
    if (run.active && token === runId) await sendWork({ cmd: 'PARSE', cursor: 0 });
  };

  const stopRun = async (message = '已停止', phase: 'stopped' | 'error' = 'stopped') => {
    run.active = false;
    run.phase = phase;
    run.message = message;
    clearInterval(heartbeat);
    solving = undefined;
    scheduler?.stop();
    scheduler = null;
    await broadcast();
  };

  /** 全部采集完成后：并发求解 → 进入回填阶段（支持 SW 重启后幂等续算 + 20s 心跳保活） */
  const solveAll = async () => {
    if (solving || !run.active) return;
    const token = solving = runId;
    const current = () => run.active && runId === token;
    try {
      run.phase = 'solve';
      const allList = run.order.map((qid) => questions.get(qid)!).filter(Boolean);
      const pending = allList.filter((q) => !answers.has(q.id));
      run.cursor = answers.size;
      run.message = `并发求解中（${answers.size}/${allList.length}）…`;
      await broadcast();

      if (!current()) return;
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
        if (!current()) return;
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
            if (!current()) return;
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
            if (!current()) return;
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
        if (!current()) return;
        scheduler = null;
      }

      if (!run.active) return; // 期间被 stop
      filledQids.clear();
      run.phase = 'fill';
      // 从采集结束时所在的实际题目开始回填。
      run.cursor = lastCollected;
      run.fillCount = 0;
      run.done = 0;
      run.empty = 0;
      run.failed = 0;
      run.message = '开始逐题回填…';
      await broadcast();
      if (current()) await sendWork({ cmd: 'FILL', cursor: run.cursor });
    } catch (error) {
      if (current()) await stopRun('求解中断：' + (error as Error).message, 'error');
    } finally {
      if (solving === token) {
        clearInterval(heartbeat);
        solving = undefined;
      }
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
      if (!saved?.state?.active || saved.tabId == null) return;
      runId = saved.runId || crypto.randomUUID();
      lastCollected = saved.lastCollected ?? 0;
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
      const hasQuestions = payload && typeof payload === 'object' ? payload.hasQuestions : undefined;
      const frameId = s.frameId ?? 0;
      const saved = await workFrame(tabId);
      const existing = workFrames.get(tabId) ?? saved;
      // 同 tab 多 frame 时，优先保留真正的答题子 frame，避免被空壳 frame 覆盖
      if (!existing || frameId !== 0 || existing.frameId === 0 || mode === 'exam-paged') {
        const keepPrimary =
          existing &&
          frameId !== 0 &&
          existing.frameId !== 0 &&
          existing.frameId !== frameId &&
          existing.hasQuestions === true &&
          hasQuestions === false;
        const primaryId = keepPrimary ? existing.frameId : frameId;
        const primaryMode = keepPrimary ? existing.mode : mode;
        const primaryHasQ = keepPrimary ? existing.hasQuestions : hasQuestions;
        const extra = keepPrimary ? [frameId, ...(existing.previous ?? [])] : existing && frameId !== 0 ? [existing.frameId, ...(existing.previous ?? [])] : [];
        const previous = [...new Set(extra)].filter(f => f && f !== primaryId).slice(0, 16);
        const target: WorkFrame = { frameId: primaryId, mode: primaryMode, hasQuestions: primaryHasQ, previous };
        workFrames.set(tabId, target);
        await browser.storage.session.set({[frameKey(tabId)]:target}).catch(() => {});
      }
    }
    // 跨导航续命：**只认本轮绑定的标签页**，否则另一个学习通标签页会把流程带偏
    if (payload && payload.mode === 'exam-paged' && ownsRun(sender,runId)) {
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
      if (state.message?.startsWith('视频弹题')) {
        log('视频弹题',state.message);
      } else if (!state.active && state.phase!=='idle') {
        log('答题结束', `${state.phase} · 共 ${state.total}，已填 ${state.done}，留空 ${state.empty}，失败 ${state.failed}`);
      }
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
    if (tabId == null || (sender as Source).frameId) throw Error('无法确定当前页面');
    if (cmd === 'stop') {
      if (ownsRun(sender,runId)) await stopRun();
      return { ok: true };
    }
    // start / retry：运行中直接忽略 —— 防止重置状态腰斩正在跑的流程
    if (run.active && run.tabId !== tabId) throw Error('另一个标签页正在运行，请先停止该任务');
    if (run.active) return { ok: true };
    await startRun(tabId);
    return { ok: true };
  });

  onMessage('QUERY_STATE', async (_, sender) => {
    await restorePromise;
    return { state: (sender as Source).tab?.id === run.tabId ? snapshot() : null };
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

  onMessage('MIXED_FLOW', async (data,sender)=>{
    const {tab,frameId}=sender as Source;
    if (tab?.id==null || !tab.url || frameId!==0) throw Error('联动只能从当前课程页启动');
    const result=await flow(tab.id,tab.url,data);
    if (data.action==='stop') {
      mixedTabs.delete(tab.id);
      const reason=data.reason ?? '';
      // Only fixed categories are logged. A page error may contain a URL, title or model response.
      const category=['验证','未提交','未确认','回填','任务点','已处理','重复','切节','课程','手动','测验','停止'].find(key=>reason.includes(key));
      log('联动停止',category ?? '流程中断');
    } else if (data.action==='running' || data.action==='quiz') {
      mixedTabs.add(tab.id);
    }
    if (data.action==='quiz') log('联动进入测验');
    if (result.seen) {
      if (!(await getSettings()).enabled) return {};
      mixedTabs.add(tab.id);
      log('恢复同一课程联动');
    }
    void powerKeeper.sync();
    return result;
  });

  async function videoFor(sender:unknown) {
    const {tab,frameId}=sender as Source;
    const id=tab?.id;
    if (id==null || frameId==null) throw Error('无法确定视频标签页');
    const url=tab?.url ? new URL(tab.url) : null;
    const course=url ? ([...url.searchParams.entries()].find(([k])=>k.toLowerCase()==='courseid')?.[1] ?? '') : '';
    let session=videoSessions.get(id);
    if (session && session.course!==course) {
      session.dispose();
      videoSessions.delete(id);
      session=undefined;
    }
    if (!session) {
      let pending=loading.get(id);
      if (!pending || pending.course !== course) {
        const key=videoKey(id);
        const promise: Promise<VideoSession> = Promise.all([getSettings(),browser.storage.session.get(key)]).then(([cfg,raw])=>{
          if (loading.get(id)?.promise !== promise) throw Error('视频页面已切换');
          const saved=raw[key] as VideoSnapshot|undefined;
          if (saved?.active && saved.course===course) log('后台恢复视频会话',`已播 ${saved.completedCount} 节`);
          let lastEvent='';
          const restored: VideoSession = new VideoSession(course,{
            active:cfg.enabled && cfg.videoAutoStart && /\/mycourse\/studentstudy|\/modules\/video/i.test(url?.pathname ?? ''),
            rate:cfg.videoRate,muted:cfg.videoMuted,
            autoNext:cfg.videoAutoNext,mixed:false,completedCount:0,
          },{
            command:async(fid,cmd)=>{
              if (cmd.action==='start') log(cmd.resumeInstance?'视频停滞，尝试恢复':'请求开播',`播放器 ${fid}`);
              try {
                const reply=await sendToFrame(id,fid,'VIDEO_CMD',cmd);
              if (cmd.action==='start') log(reply.waitingQuiz?'等待视频弹题':reply.playing?'确认开播':'未确认播放',`播放器 ${fid}`);
                return reply;
              } catch(err) {
                log('播放器通信中断',cmd.action);
                throw err;
              }
            },
            probe:fid=>sendToFrame(id,fid,'VIDEO_PROBE',undefined),
            navigate:async()=>{
              log('请求下一任务');
              try {
                const res=await sendToFrame(id,0,'CHAPTER_NEXT',undefined);
                log(res.ok?'切节已确认':'切节未确认',res.ok?'':res.message);
                return res;
              } catch(error) {
                log('切节回执中断');
                throw error;
              }
            },
            status:()=>sendToFrame(id,0,'CHAPTER_STATUS',undefined),
            hasQuiz:async()=>{
              const target=await workFrame(id);
              if (!target?.frameId) return false;
              const candidates=[target.frameId,...(target.previous ?? [])];
              const replies=await Promise.all(candidates.map(frame=>
                sendToFrame(id,frame,'CHAPTER',{action:'probe',round:1,token:'peek-'+Date.now()}).catch(()=>null),
              ));
              return replies.some(r=>r?.status==='ready');
            },
            emit:state=>{
              const event=state.warning?'等待验证':state.playing?'播放中':state.ended?'结束':state.active?'等待播放':'未启动';
              if (lastEvent!==event && (state.active || state.ended || state.warning)) {
                log('视频状态',`${event} · 已播 ${state.completedCount} 节 · ${Math.floor(state.currentTime)} 秒`);
              }
              lastEvent=event;
              void powerKeeper.sync();
              void sendToFrame(id,0,'VIDEO_STATE',state).catch(()=>{});
            },
            save:data=>{ if (videoSessions.get(id)===restored) void browser.storage.session.set({[key]:data}).catch(()=>{}); },
          },cfg.enabled ? saved : undefined);
          videoSessions.set(id,restored);
          return restored;
        }).finally(()=>{ if (loading.get(id)?.promise === promise) loading.delete(id); });
        pending={course,promise};
        loading.set(id,pending);
      }
      session=await pending.promise;
    }
    return {session,frameId};
  }

  onMessage('VIDEO_HELLO',async (data,sender)=>{
    const {session,frameId}=await videoFor(sender);
    await session.hello(frameId,data);
    return {ok:true};
  });
  onMessage('VIDEO_GONE',async ({instance},sender)=>{
    const {session,frameId}=await videoFor(sender);
    session.gone(frameId,instance);
    return {ok:true};
  });
  onMessage('VIDEO_STATE',async (state,sender)=>{
    const {session,frameId}=await videoFor(sender);
    session.update(frameId,state);
    return {ok:true};
  });
  onMessage('VIDEO_ENDED',async ({instance},sender)=>{
    const {session,frameId}=await videoFor(sender);
    log('收到播放结束通知',`播放器 ${frameId}`);
    await session.ended(frameId,instance);
    return {ok:true};
  });
  onMessage('VIDEO_CMD',async (cmd,sender)=>{
    const {session}=await videoFor(sender);
    const id=(sender as Source).tab!.id!;
    if (cmd.action==='start') {
      log('开始连播',cmd.mixed?'联动模式':'仅视频');
      const token=Symbol();
      pendingStarts.set(id,token);
      try {
        const cfg=await getSettings();
        if (pendingStarts.get(id)!==token || videoSessions.get(id)!==session) return {ok:true};
        if (!cfg.enabled) throw Error('插件总开关已暂停');
        await session.command(cmd,cfg.videoAutoNext);
        void powerKeeper.sync();
      } finally {
        if (pendingStarts.get(id)===token) pendingStarts.delete(id);
      }
    } else {
      if (cmd.action==='stop') pendingStarts.delete(id);
      await session.command(cmd);
      if (cmd.action==='stop') void powerKeeper.sync();
    }
    return {ok:true};
  });
  onMessage('CHAPTER_NEXT',async (_,sender)=>(await videoFor(sender)).session.next());
  onMessage('QUERY_VIDEO_STATE',async (_,sender)=>{
    const {session,frameId}=await videoFor(sender);
    if (frameId===0 && session.active) await session.watchdog();
    return {state:session.state,active:session.active};
  });

  onMessage('QUESTION_PARSED', async ({ runId: token, question, totalInPaper, paperIndex }, sender) => {
    await restorePromise;
    if (!ownsRun(sender,token) || run.phase !== 'collect') return {goto:null};
    if (!Number.isInteger(totalInPaper) || !Number.isInteger(paperIndex) ||
        paperIndex < 0 || paperIndex >= totalInPaper || (run.total && run.total !== totalInPaper)) {
      await stopRun('答题卡缺失或题量发生变化，请刷新后重试', 'error');
      return {goto:null};
    }
    run.total = totalInPaper;
    lastCollected = paperIndex;
    run.cursor = paperIndex;
    if (!questions.has(question.id)) {
      questions.set(question.id, question);
      run.order[paperIndex] = question.id;
    }
    run.navCount += 1;
    run.message = `遍历整卷（${questions.size}/${run.total}）…`;
    const next = (paperIndex + 1) % run.total;
    run.cursor = next;
    await broadcast();
    if (!ownsRun(sender,token) || run.phase !== 'collect') return {goto:null};

    // 采满 → 求解；导航次数超限（解析反复失败）→ 带着已采的强制进入求解
    if (questions.size >= run.total || run.navCount > run.total * 2 + 4) {
      if (questions.size < run.total) {
        run.message = `有 ${run.total - questions.size} 题始终解析失败，跳过`;
      }
      void solveAll();
      return { goto: null };
    }
    // 从当前位置向后走，走到卷尾就绕回第 1 题补采（用户可能不从第 1 题开始）
    return { goto: next };
  });

  onMessage('FILL_REQUEST', async ({ runId: token, qid, paperIndex }, sender) => {
    await restorePromise;
    if ((sender as Source).tab?.id !== run.tabId) {
      return { answer:null, reason:'非本轮标签页，已忽略', goto:null };
    }
    if (!ownsRun(sender,token) || run.phase !== 'fill' || !qid ||
        run.order[paperIndex] !== qid || filledQids.has(qid)) {
      return { answer: null, reason: '题目或运行批次不匹配，已忽略', goto: null };
    }
    const result = answers.get(qid) ?? { answer: null, reason: '无求解结果' };
    run.cursor = paperIndex;
    // 跳转决策统一由 FILL_RESULT 作出，避免最后一题填完后多跳一次页
    return { answer: result.answer, reason: result.reason, goto: null };
  });

  onMessage('FILL_RESULT', async ({ runId: token, qid, paperIndex, kind, reason }, sender) => {
    await restorePromise;
    if (!ownsRun(sender,token) || run.phase !== 'fill') return {ok:true,goto:null};
    const curIndex = paperIndex ?? run.cursor;
    const expected = run.order[curIndex];
    if (!Number.isInteger(curIndex) || curIndex < 0 || curIndex >= run.total ||
        (expected !== qid && !(kind === 'failed' && qid === `unknown_${curIndex}`))) {
      await stopRun('答题卡与采集结果不一致，已停止回填', 'error');
      return {ok:true,goto:null};
    }
    const dedupKey = expected ?? qid;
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
      run.active = false;
      run.phase = 'done';
      run.message = `完成：已填 ${run.done}，留空 ${run.empty}，失败 ${run.failed}`;
      await broadcast();
      return { ok: true, goto: null };
    }

    for (let step = 1; step < run.total; step++) {
      const goto = (curIndex + step) % run.total;
      if (filledQids.has(run.order[goto] ?? `unknown_${goto}`)) continue;
      run.cursor = goto;
      await broadcast();
      return { ok:true, goto:ownsRun(sender,token) && run.phase === 'fill' ? goto : null };
    }
    await stopRun('无法定位下一道未填题目，已停止回填', 'error');
    return {ok:true,goto:null};
  });

  onMessage('NAV_ERROR', async ({ runId: token, phase, reason }, sender) => {
    await restorePromise;
    if (!ownsRun(sender,token) || run.phase !== phase) return {ok:true};
    run.failed += 1;
    addNote(`${phase === 'collect' ? '采集' : '回填'}切题失败：${reason}`);
    await stopRun(reason, 'error');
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
    try {
      if (tabId == null) throw Error('未知标签页');
      const target = await workFrame(tabId);
      if (!target || target.mode === 'exam-paged') throw Error('未检测到答题子页面，请等待题目加载后重试');
      const frames = [target.frameId, ...(target.previous ?? [])];
      let lastErr: unknown;
      for (const fid of frames) {
        try {
          return await sendToFrame(tabId, fid, type, undefined) as never;
        } catch (e) {
          lastErr = e;
        }
      }
      throw lastErr ?? Error('未检测到答题子页面，请等待题目加载后重试');
    } catch (err) {
      if (type === 'CMD_STOP') return {ok:true} as never;
      if (type === 'CMD_SINGLE') return {ok:false,message:(err as Error).message} as never;
      throw err;
    }
  };

  onMessage('CHAPTER', async (payload, sender) => {
    const from = sender as { tab?: {id?: number; url?: string}; frameId?: number };
    const id = from.tab?.id;
    if (id == null || from.frameId !== 0 || !from.tab?.url?.includes('/studentstudy'))
      throw Error('请进入章节测验，等待题目加载后再试');
    // 仅探测阶段可以查询其他页面。作答、提交、重做和取消始终绑定原页面。
    if (payload.action === 'probe') {
      const target = await workFrame(id);
      if (!target?.frameId) throw Error('未检测到章节测验');
      const candidates = [target.frameId,...(target.previous ?? [])];
      const replies = await Promise.all(candidates.map(async frame => {
        const reply = await sendToFrame(id,frame,'CHAPTER',payload).catch(()=>null);
        return reply && {...reply,frame};
      }));
      const ready = replies.filter(res=>res?.status === 'ready');
      if (ready.length > 1) {
        log('测验冲突','检测到多份可答测验');
        return {status:'end',message:'检测到多份可答测验，请仅保留当前任务后重试'};
      }
      if (ready.length === 1) {
        log('测验就绪',`子页面 ${ready[0]!.frame}`);
        return ready[0]!;
      }
      const done = replies.find(res=>res?.status === 'complete' && res.alreadyDone);
      if (done) {
        log('测验已完成',`子页面 ${done.frame}`);
        return done;
      }
      const current = replies.find(Boolean);
      if (!current) throw Error('当前测验页面未响应');
      return current;
    }
    const frame = payload.frame;
    if (!frame) throw Error('未绑定测验页面，已停止');
    const stage={solve:'作答',submit:'提交',result:'判分',retry:'重做',cancel:'取消'}[payload.action];
    try {
      const res=await sendToFrame(id,frame,'CHAPTER',payload);
      if (res.status!=='wait' || payload.action==='submit')
        log('章节测验 · '+stage,`第 ${payload.round} 轮 · ${res.status}`+(res.status==='end'?' · '+res.message:''));
      return {...res,frame};
    } catch(error) {
      log('测验回执中断',stage);
      throw error;
    }
  });

  async function manualQuiz(sender:unknown,action:'probe'|'cancel') {
    const {tab,frameId}=sender as Source;
    if (tab?.id==null || frameId!==0 || !tab.url?.includes('/studentstudy')) return;
    const id=tab.id;
    const {session}=await videoFor(sender);
    const replies=await Promise.all(session.playerIds.map(async fid=>{
      const result=await sendToFrame(id,fid,'VIDEO_INLINE',action).catch(()=>null);
      return result?.present ? fid : undefined;
    }));
    const found=replies.filter((fid):fid is number=>fid!=null);
    if (action==='cancel' || !found.length) return;
    if (found.length>1) throw Error('发现多个播放器弹题，请先确认当前播放器');
    if (session!==videoSessions.get(id)) throw Error('视频页面已变化');
    return sendToFrame(id,found[0],'VIDEO_INLINE','fill');
  }
  onMessage('CMD_START', async (_p,sender)=>{
    if (await manualQuiz(sender,'probe')) return {ok:true};
    return forwardToWorkFrame((sender as Source).tab?.id,'CMD_START');
  });
  onMessage('CMD_STOP', async (_p,sender)=>{
    await manualQuiz(sender,'cancel');
    return forwardToWorkFrame((sender as Source).tab?.id,'CMD_STOP');
  });
  onMessage('CMD_RETRY', async (_p, sender) =>
    forwardToWorkFrame((sender as { tab?: { id?: number } }).tab?.id, 'CMD_RETRY'),
  );
  onMessage('CMD_SINGLE', async (_p,sender)=>{
    const inline=await manualQuiz(sender,'probe');
    if (inline) return {ok:!!inline.filled,message:inline.filled?'视频弹题已填入，请手动确认':'未能填入视频弹题，请检查播放器'};
    return forwardToWorkFrame((sender as Source).tab?.id,'CMD_SINGLE');
  });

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
