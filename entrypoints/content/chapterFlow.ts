import { detectVerificationGate } from '../../shared/videoUtils';
import { cardState, chapterKey } from './chapterDom';
import { findSafeConfirmDialog } from './confirmDialog';
import { taskStatus } from './chapterNav';
import { sendToBackground } from '../../shared/messaging';
import type { MessageMap } from '../../shared/types/messages';
type Request = MessageMap['CHAPTER']['req'];
type Result = MessageMap['CHAPTER']['res'];
// Persist only a compact task fingerprint, never a course URL or page text.
function taskFingerprint(key:string) {
  let hash=2166136261;
  for (let i=0;i<key.length;i++) hash=Math.imul(hash ^ key.charCodeAt(i),16777619);
  return (hash>>>0).toString(16);
}
const wait = (message: string): Result => ({status:'wait', message});

export interface ChapterBindOptions {
  getVideoOptions?: () => { rate?: number; muted?: boolean };
  onStateChange?: (running: boolean) => void;
}

export function bindChapter(root: ShadowRoot, busy: () => boolean, options?: ChapterBindOptions) {
  root.querySelector<HTMLElement>('#zd-chapter-row')!.hidden = false;
  const btn = root.querySelector<HTMLButtonElement>('#zd-chapter')!;
  const note = root.querySelector<HTMLElement>('#zd-mixed-note')!;
  const show = (msg:string) => { note.textContent = msg; };
  let current: Request | undefined;
  let generation = 0;
  const context = () => taskFingerprint(chapterKey());
  const quizTab = () => {
    if (taskStatus() === 'quiz') return true;
    if (document.querySelector('.prev_ul li,[id^="dct"]')) return false;
    const jobs = document.querySelectorAll('.ans-job:not(.ans-job-finished) .ans-job-title');
    return jobs.length === 1 && /(?:章节|随堂|课后|单元)?(?:测验|测试|练习|习题|作业)/.test(jobs[0].textContent ?? '');
  };
  const pause = () => sendToBackground('VIDEO_CMD',{action:'stop'});
  function stop(message: string) {
    generation++;
    void sendToBackground('MIXED_FLOW',{action:'stop',reason:message}).catch(()=>{});
    if (current) void sendToBackground('CHAPTER',{...current,action:'cancel'}).catch(()=>{});
    current = undefined;
    btn.disabled = false;
    btn.textContent = '联动 · 视频弹题与章节测验';
    options?.onStateChange?.(false);
    show(message);
    void pause().catch(()=>{});
  }
  for (const id of ['#zd-stop','#zd-v-stop']) {
    root.querySelector(id)!.addEventListener('click', () => {
      if (btn.disabled) stop('已停止连播与测验，已提交的成绩无法撤销');
      else generation++; // A pending restore must not undo a stop.
    });
  }
  for (const id of ['#zd-start','#zd-current','#zd-v-next','#zd-v-start']) {
    root.querySelector(id)!.addEventListener('click', e => {
      if (!btn.disabled) return;
      e.stopImmediatePropagation();
      show('请先停止视频与测验联动');
    },true);
  }

  const launch = async (restored?:string[]) => {
    if (busy()) return show('请先停止正在运行的答题任务');
    if (btn.disabled || (!restored && !confirm('本次联动会自动提交当前课程的视频弹题和章节测验答案。章节测验未满分且允许重做时会再提交一次，可能消耗次数或覆盖成绩。同一标签页切章重载后将继续联动。继续吗？'))) return;
    const session = ++generation;
    const scope = () => {
      const map = new Map<string, string>();
      for (const [k, v] of new URL(location.href).searchParams) map.set(k.toLowerCase(), v);
      return JSON.stringify([map.get('courseid') ?? null, map.get('clazzid') ?? map.get('classid') ?? null]);
    };
    const course = scope();
    btn.disabled = true;
    btn.textContent = '联动运行中';
    options?.onStateChange?.(true);
    const alive = () => generation === session;
    const unsafe = () => scope() !== course || detectVerificationGate(document);
    let wakeWait: (() => void) | undefined;
    const delay = () => new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (wakeWait === done) wakeWait = undefined;
        resolve();
      };
      const timer = setTimeout(done, 1000);
      wakeWait = done;
    });
    const onWake = () => {
      if (!document.hidden) wakeWait?.();
    };
    document.addEventListener('visibilitychange', onWake);
    window.addEventListener('focus', onWake);
    const seen = new Set<string>(restored);
    let inQuiz = false;
    const checkpoint = (quiz:boolean) => {
      inQuiz = quiz;
      return sendToBackground('MIXED_FLOW',quiz ? {action:'quiz'} : {action:'running',seen:[...seen].slice(-256)});
    };
    const play = async () => {
      await checkpoint(false);
      if (alive() && !unsafe() && !quizTab()) {
        const videoOpts = options?.getVideoOptions?.();
        await sendToBackground('VIDEO_CMD',{
          action:'start',
          mixed:true,
          ...(videoOpts?.rate !== undefined ? {rate:videoOpts.rate} : {}),
          ...(videoOpts?.muted !== undefined ? {muted:videoOpts.muted} : {}),
        });
      }
    };
    const heartbeat = setInterval(() => {
      if (!alive()) return;
      if (!inQuiz && !unsafe()) void checkpoint(false).catch(()=>{});
      void sendToBackground('QUERY_VIDEO_STATE',undefined).catch(()=>{});
    },15000);
    try {
      if (unsafe()) return stop('需要人工验证，已停止');
      if (!quizTab()) await play();
      let waiting = 0;
      let tick = 0;
      let forceQuiz = false;
      while (alive()) {
        if (unsafe())
          return stop('课程已变更或需人工验证，已停止');
        const key = context();
        const tabIsQuiz = quizTab();
        if (!tabIsQuiz && !forceQuiz) {
          if (inQuiz) {
            await play();
            if (!alive()) return;
          }
          waiting = 0;
          show('联动中 · 自动处理视频弹题和章节测验');
          tick++;
          // 首拍跳过避免读到未初始化状态；之后每 2 秒巡检视频状态及同页/非标准标题测验
          if (tick >= 2 && tick % 2 === 0) {
            const queried = await sendToBackground('QUERY_VIDEO_STATE',undefined).catch(()=>null);
            if (!alive()) return;
            const state = queried?.state;
            if (state?.warning) return stop(state.warning);
            if (state?.yieldQuiz) {
              forceQuiz = true;
              continue;
            }
            if (state && !state.active && state.message) {
              if (!seen.has(key)) {
                const peek = await sendToBackground('CHAPTER',{
                  action:'probe',round:1,token:'peek-'+Date.now(),
                }).catch(()=>null);
                if (!alive()) return;
                if (peek?.status === 'ready') {
                  forceQuiz = true;
                  continue;
                }
              }
              return stop(state.message || '连播结束');
            }
          }
          await delay();
          continue;
        }
        const enteredByTab = tabIsQuiz;
        // 同页测验刚提交成功时，平台会立刻给测验容器加 .ans-job-finished 使 taskStatus() 变为 document；
        // 只要仍在同一章节同一标签页（context() === key），不得把它误判为“切走了任务点”。
        const stillOnQuiz = (allowFinished = false) =>
          !enteredByTab || quizTab() || (allowFinished && context() === key && taskStatus() === 'document');
        forceQuiz = false;
        if (seen.has(key)) return stop('本节已处理，已阻止重复提交');
        if (!waiting) {
          await checkpoint(true);
          if (!alive()) return;
          await pause();
          if (!alive()) return;
          if (unsafe() || key !== context() || !stillOnQuiz()) return stop('任务点已切换，已停止');
        }
        show('正在识别章节测验…');
        const req: Request = {action:'probe',round:1,token:crypto.randomUUID()};
        const probe = await sendToBackground('CHAPTER',{...req}).catch(()=>null);
        if (!alive()) return;
        if (unsafe() || key !== context() || !stillOnQuiz()) return stop('任务点已切换，已停止');
        if (probe?.status === 'end') return stop(probe.message);
        if (probe?.status === 'complete' && probe.alreadyDone) {
          waiting = 0;
          seen.add(key);
          show(probe.message || '本节测验已完成，自动前往下一节');
          await checkpoint(false);
          if (!alive()) return;
          if (unsafe()) return stop('课程已变更或需人工验证，已停止');
          if (context() === key && stillOnQuiz()) {
            const nav = await sendToBackground('CHAPTER_NEXT',undefined);
            if (!alive()) return;
            if (!nav.ok && context() === key) return stop(nav.message);
            for (let n=0;n<15 && context() === key && alive();n++) await delay();
          }
          if (!alive()) return;
          if (unsafe()) return stop('课程已变更或需人工验证，已停止');
          if (context() === key && stillOnQuiz()) return stop('切节未生效，请手动检查');
          if (!quizTab()) await play();
          continue;
        }
        if (probe?.status !== 'ready') {
          if (++waiting > 30) return stop('未找到可答的章节测验，请检查任务点');
          await delay();
          continue;
        }
        if (!probe.title || !probe.frame || !Number.isInteger(probe.frame) || probe.frame < 1) return stop('无法确认测验子页面');
        waiting = 0;
        seen.add(key);
        current = req;
        req.frame = probe.frame;
        req.title = probe.title;
        req.action = 'solve';
        let polls = 0;
        let advanced = false;
        let topConfirmed = false;
        const confirmOuterDialog = (kind: 'submit' | 'retry') => {
          if (topConfirmed) return false;
          const docs: Document[] = [document];
          const cardDoc = cardState().loaded;
          if (cardDoc && cardDoc !== document) docs.push(cardDoc);
          for (const doc of docs) {
            const match = findSafeConfirmDialog(kind, doc);
            if (match) {
              topConfirmed = true;
              match.ok.click();
              show(kind === 'submit' ? '已自动确认提交，等待判分…' : '已自动确认重做，等待题目加载…');
              return true;
            }
          }
          return false;
        };
        while (alive()) {
          const allowFinished = req.action === 'result';
          if (key !== context() || unsafe() || !stillOnQuiz(allowFinished)) return stop('已切换任务或需要验证，已停止');
          if (req.action === 'solve') show('第' + req.round + '轮 · ' + (req.round === 2 ? '独立重解中' : '正在作答'));
          let res: Result;
          try {
            res = await sendToBackground('CHAPTER',{...req});
          } catch (err) {
            // A page navigation can close the submit reply port. Never send submit twice.
            if (!['submit','result','retry'].includes(req.action)) throw err;
            res = {...wait('等待测验页面加载'),frame:req.frame};
          }
          if (!alive()) return;
          if (unsafe()) return stop('课程已变更或需人工验证，已停止');
          if (res.frame !== req.frame || (res.title && res.title !== req.title)) return stop('测验子页面已变更');
          show(res.message);
          if (res.status === 'end') return stop(res.message);
          if (res.status === 'complete' && req.action === 'result') {
            advanced = key !== context() || (enteredByTab && !stillOnQuiz(true));
            break;
          }
          if (key !== context() || !stillOnQuiz(req.action === 'result' || req.action === 'submit'))
            return stop('任务点已切换，已停止');
          if ((res.status === 'ready' && req.action !== 'solve' && req.action !== 'retry') ||
              (res.status === 'retry' && (req.action !== 'result' || req.round !== 1)) ||
              res.status === 'complete' || (req.action === 'solve' && res.status !== 'ready'))
            return stop('测验响应与当前步骤不符');
          if (res.status === 'ready') {
            req.resume = req.action === 'solve' ? res.resume : undefined;
            req.action = req.action === 'retry' ? 'solve' : 'submit';
            polls = 0;
            topConfirmed = false;
            continue;
          }
          if (res.status === 'retry') {
            req.round = 2;
            req.action = 'retry';
            polls = 0;
            topConfirmed = false;
          } else if (req.action === 'submit') {
            req.action = 'result';
            topConfirmed = false;
          } else if (res.status === 'wait' && (req.action === 'result' || req.action === 'retry')) {
            confirmOuterDialog(req.action === 'result' ? 'submit' : 'retry');
          }
          if (++polls > 60) return stop('未确认成绩或重做页面，已停止，请检查平台提示');
          await delay();
        }
        if (!alive()) return;
        current = undefined;
        await delay();
        if (!alive()) return;
        if (unsafe()) return stop('课程已变更或需人工验证，已停止');
        if (!advanced && context() === key && stillOnQuiz(true)) {
          await checkpoint(false);
          if (!alive()) return;
          if (unsafe()) return stop('课程已变更或需人工验证，已停止');
          if (context() === key && stillOnQuiz(true)) {
            const nav = await sendToBackground('CHAPTER_NEXT',undefined);
            if (!alive()) return;
            if (!nav.ok && context() === key) return stop(nav.message);
            for (let n=0;n<15 && context() === key && alive();n++) await delay();
          }
        }
        if (!alive()) return;
        if (unsafe()) return stop('课程已变更或需人工验证，已停止');
        if (context() === key && stillOnQuiz(true)) return stop('切节未生效，请手动检查');
        if (!quizTab()) await play();
      }
    } catch (err) {
      if (alive()) stop('已停止 · ' + (err as Error).message);
    } finally {
      clearInterval(heartbeat);
      document.removeEventListener('visibilitychange', onWake);
      window.removeEventListener('focus', onWake);
      wakeWait?.();
    }
  };
  btn.onclick = () => launch();
  void sendToBackground('MIXED_FLOW',{action:'restore'}).then(result=>{
    if (generation===0 && result?.seen && !busy()) return launch(result.seen);
  }).catch(()=>{});
}
