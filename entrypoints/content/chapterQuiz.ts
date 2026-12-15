import { detectVerificationGate } from '../../shared/videoUtils';
import { getCurrentChapterTitle } from './chapterDom';
import { onMessage, sendToBackground } from '../../shared/messaging';
import type { MessageMap } from '../../shared/types/messages';
import { runWholePage, stopWholePage } from './wholePage';
import { isExamStylePage, parseAllExamQuestions } from './parse/exam';
import { parseAllQuestions } from './parse';
import { readPaper, readGrade } from './chapterScore';

type Request = MessageMap['CHAPTER']['req'];
type Result = MessageMap['CHAPTER']['res'];
const end = (message: string): Result => ({status:'end', message});
const wait = (message: string): Result => ({status:'wait', message});

function button(label: RegExp, root: ParentNode = document) {
  const matches = Array.from(root.querySelectorAll<HTMLElement>(
    'a,button,input[type=button],input[type=submit],[role=button],span[onclick],div[onclick]'
  )).filter(el => el.getClientRects().length && !/hidden|collapse/.test(getComputedStyle(el).visibility)
    && !el.matches(':disabled,.disabled,[aria-disabled=true]')
    && label.test((el.innerText || el.getAttribute('value') || '').replace(/\s/g,'')));
  return matches.length === 1 ? matches[0] : undefined;
}

function questions() {
  return isExamStylePage() ? parseAllExamQuestions() : parseAllQuestions();
}

export function registerChapter() {
  let pending: {token:string; title:string; count:number; snapshot:string} | undefined;
  let active = '';
  let confirmation = '';
  const snapshot = () => JSON.stringify(questions().map(p => [p.data.id,p.data.stem,p.answerInput?.value,
    p.optionInputs.filter(o => (o.input as HTMLInputElement).checked ||
      (o.label ?? o.input).matches('.check_answer') || o.label?.querySelector('.check_answer')).map(o => o.key),
    p.blankInputs.map(b => b.value)]));
  onMessage('CHAPTER', async (req): Promise<Result> => {
    if (req.action === 'cancel') {
      if (active === req.token) { active = ''; pending = undefined; stopWholePage(); }
      return end('已停止');
    }
    const text = document.body.innerText;
    if (detectVerificationGate(document) || /剩余考试时间/.test(text) || /exam-ans|reVersionTest/i.test(location.pathname))
      return end('请人工检查当前页面');
    const paper = readPaper(text);
    const submit = button(/^(提交|提交作业|提交答案|交卷|提交测验)$/);
    const retry = button(/^(重做|重新作答|重新答题|再做一次|重新测验|重新做题|重新测试)$/);
    const grade = readGrade(text);
    if (req.action === 'probe') {
      if (!paper || !submit || retry || !questions().length) return wait('等待章节测验加载');
      return {status:'ready',title:paper.title,message:'已检测到章节测验'};
    }
    if (req.action === 'result' || req.action === 'retry') {
      const dialogs = Array.from(document.querySelectorAll<HTMLElement>(
        '[role=dialog],.layui-layer,.popWindow,.cx-dialog,.el-dialog,.popDiv'
      )).filter(d => d.getClientRects().length && getComputedStyle(d).visibility !== 'hidden');
      if (dialogs.length) {
        const dialog = dialogs[0];
        const prompt = dialog.innerText.replace(/\s/g,'');
        const expected = req.action === 'result' ? /(?:确定|确认|是否).*提交/ : /(?:确定|确认|是否).*(重做|重新作答)/;
        const ok = button(/^(确定|确认|确认提交|确定提交|确认重做)$/,dialog);
        const id = [req.token,req.round,req.action].join('/');
        if (dialogs.length === 1 && confirmation !== id && expected.test(prompt) && ok &&
          !/未答|漏答|未完成|空题|未作答|不可撤销.*扣分/.test(prompt)) {
          confirmation = id;
          ok.click();
        }
        return wait('等待平台确认，请检查弹窗');
      }
    }
    if (req.action === 'result') {
      if (submit && !retry) return wait('等待提交完成，请检查是否有确认弹窗');
      if (!req.title || !text.replace(/\s/g,'').includes(req.title)) return wait('等待测验成绩');
      if (!grade) return wait('等待判分，未确认成绩不会重做');
      const msg = '第' + req.round + '轮得分 ' + grade.score + '/' + grade.max;
      if (grade.score === grade.max || req.round >= 2) return {status:'complete', message:msg};
      if (!retry || /剩余(?:重做|作答)?次数\s*[:：]?\s*0|次数已用完|已截止/.test(text))
        return {status:'complete',message:msg + '，没有可用的重做入口'};
      retry.click();
      return {status:'retry',message:msg + '，等待重新作答'};
    }
    if (req.action === 'retry') {
      if (!submit || !paper || retry) return wait('等待第二轮题目');
      return paper.title === req.title ? {status:'ready',message:'重新读取题目'} : end('测验已切换');
    }
    if (!paper || !submit || retry || (req.title && req.title !== paper.title))
      return end('无法确认测验标题、题量或唯一提交按钮，未提交');
    if (req.action === 'submit') {
      const saved = pending;
      pending = undefined;
      if (!saved || saved.token !== req.token || saved.title !== paper.title ||
        saved.count !== paper.count || saved.snapshot !== snapshot()) return end('卷面已变动，已取消提交');
      submit.click();
      return wait('已点击提交，若平台要求确认请手动确认');
    }
    if (active && active !== req.token && pending) return end('已有测验等待提交');
    active = req.token;
    pending = undefined;
    const state = await runWholePage(req.round === 2);
    if (active !== req.token || state?.phase !== 'done' || state.total !== paper.count ||
        state.done !== paper.count || state.failed || state.empty || questions().length !== paper.count)
      return end('未能确认全部题目回填成功，未提交');
    pending = {token:req.token,title:paper.title,count:paper.count,snapshot:snapshot()};
    return {status:'ready',title:paper.title,message:'已全部回填，准备提交'};
  });
}

export function bindChapter(root: ShadowRoot, busy: () => boolean) {
  root.querySelector<HTMLElement>('#zd-chapter-row')!.hidden = false;
  const btn = root.querySelector<HTMLButtonElement>('#zd-chapter')!;
  const note = root.querySelector<HTMLElement>('#zd-mixed-note')!;
  const show = (msg:string) => { note.textContent = msg; };
  let current: Request | undefined;
  let generation = 0;
  const context = () => {
    const tab = document.querySelector('.prev_ul li.active,.tabtags .currents,[id^="dct"].active,[id^="dct"].currents');
    return [location.href,getCurrentChapterTitle(),tab?.textContent].join('|');
  };
  const quizTab = () => {
    const tab = document.querySelector('.prev_ul li.active,.tabtags .currents,[id^="dct"].active,[id^="dct"].currents');
    return /章节测验|章节测试|章节练习/.test(
      [tab?.textContent,tab?.getAttribute('title'),tab?.querySelector('a,span')?.getAttribute('title'),
        document.querySelector('.ans-job:not(.ans-job-finished) .ans-job-title')?.textContent].join(''));
  };
  const pause = () => sendToBackground('VIDEO_CMD',{action:'stop'}).catch(()=>{});
  function stop(message: string) {
    generation++;
    if (current) void sendToBackground('CHAPTER',{...current,action:'cancel'}).catch(()=>{});
    current = undefined;
    btn.disabled = false;
    show(message);
    void pause();
  }
  for (const id of ['#zd-stop','#zd-v-stop']) {
    root.querySelector(id)!.addEventListener('click', () => {
      if (btn.disabled) stop('已停止连播与测验，已提交的成绩无法撤销');
    });
  }
  for (const id of ['#zd-start','#zd-current','#zd-v-next','#zd-v-start']) {
    root.querySelector(id)!.addEventListener('click', e => {
      if (!btn.disabled) return;
      e.stopImmediatePropagation();
      show('请先停止视频与测验联动');
    },true);
  }

  btn.onclick = async () => {
    if (busy()) return show('请先停止正在运行的答题任务');
    if (btn.disabled || !confirm('本次连播遇到章节测验会自动提交。若未满分且允许重做，将再提交一次，可能消耗次数或覆盖成绩。继续吗？')) return;
    const session = ++generation;
    const course = new URL(location.href).searchParams.get('courseId');
    btn.disabled = true;
    const alive = () => generation === session;
    const delay = () => new Promise(resolve => setTimeout(resolve,1000));
    const seen = new Set<string>();
    const heartbeat = setInterval(() => {
      void sendToBackground('QUERY_VIDEO_STATE',undefined).catch(()=>{});
    },15000);
    try {
      if (!quizTab()) await sendToBackground('VIDEO_CMD',{action:'start',mixed:true});
      let waiting = 0;
      let tick = 0;
      while (alive()) {
        if (new URL(location.href).searchParams.get('courseId') !== course || detectVerificationGate(document))
          return stop('课程已变更或需人工验证，已停止');
        const key = context();
        if (!quizTab()) {
          waiting = 0;
          show('连播中 · 遇到章节测验会自动作答');
          if (tick++ % 10 === 0) {
            const {state} = await sendToBackground('QUERY_VIDEO_STATE',undefined);
            if (!alive()) return;
            if (state?.warning || (state?.ended && !state.active)) return stop(state.message || '连播结束');
          }
          await delay();
          continue;
        }
        if (seen.has(key)) return stop('本节已处理，已阻止重复提交');
        show('正在识别章节测验…');
        const req: Request = {action:'probe',round:1,token:crypto.randomUUID()};
        const probe = await sendToBackground('CHAPTER',req).catch(()=>null);
        if (!alive()) return;
        if (key !== context()) continue;
        if (probe?.status === 'end') return stop(probe.message);
        if (probe?.status !== 'ready') {
          if (++waiting > 30) return stop('未找到可答的章节测验，请检查任务点');
          await delay();
          continue;
        }
        seen.add(key);
        current = req;
        req.frame = probe.frame;
        req.title = probe.title;
        req.action = 'solve';
        await pause();
        let polls = 0;
        while (alive()) {
          if (key !== context() || detectVerificationGate(document)) return stop('已切换任务或需要验证，已停止');
          if (req.action === 'solve') show('第' + req.round + '轮 · ' + (req.round === 2 ? '独立重解中' : '正在作答'));
          let res: Result;
          try {
            res = await sendToBackground('CHAPTER',req);
          } catch (err) {
            if (!['result','retry'].includes(req.action)) throw err;
            res = wait('等待测验页面加载');
          }
          if (!alive()) return;
          if (key !== context()) return stop('任务点已切换，已停止');
          show(res.message);
          if (res.status === 'end') return stop(res.message);
          if (res.status === 'complete') break;
          if (res.status === 'ready') {
            req.action = req.action === 'retry' ? 'solve' : 'submit';
            polls = 0;
            continue;
          }
          if (res.status === 'retry') {
            req.round = 2;
            req.action = 'retry';
            polls = 0;
          } else if (req.action === 'submit') req.action = 'result';
          if (++polls > 60) return stop('未确认成绩或重做页面，已停止，请检查平台提示');
          await delay();
        }
        if (!alive()) return;
        current = undefined;
        await delay();
        if (!alive()) return;
        if (context() !== key) return stop('任务点已切换');
        const nav = await sendToBackground('CHAPTER_NEXT',undefined);
        if (!alive()) return;
        if (!nav.ok) return stop(nav.message);
        for (let n=0;n<15 && context() === key && alive();n++) await delay();
        if (!alive()) return;
        if (context() === key) return stop('切节未生效，请手动检查');
        if (!quizTab()) await sendToBackground('VIDEO_CMD',{action:'start',mixed:true});
      }
    } catch (err) {
      if (alive()) stop('已停止 · ' + (err as Error).message);
    } finally {
      clearInterval(heartbeat);
    }
  };
}
