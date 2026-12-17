import { detectVerificationGate } from '../../shared/videoUtils';
import { onMessage } from '../../shared/messaging';
import type { MessageMap } from '../../shared/types/messages';
import { runWholePage, stopWholePage } from './wholePage';
import { countDeclaredQuestions, isExamStylePage, parseAllExamQuestions } from './parse/exam';
import { parseAllQuestions } from './parse';
import { paperHeader, paperMax, readPaper, readGrade, submitted } from './chapterScore';
import { findVisibleDialogs, readDialogPrompt } from './confirmDialog';
import type { ParsedQuestion } from '../../shared/types/question';

type Request = MessageMap['CHAPTER']['req'];
type Result = MessageMap['CHAPTER']['res'];
const end = (message: string): Result => ({status:'end', message});
const wait = (message: string): Result => ({status:'wait', message});

function visible(el: HTMLElement) {
  return el.getClientRects().length && !el.closest('[hidden],[aria-hidden=true]') &&
    !/hidden|collapse/.test(getComputedStyle(el).visibility) && getComputedStyle(el).display !== 'none';
}

function buttons(label: RegExp, includeDisabled = false, root: ParentNode = document) {
  const matches = Array.from(root.querySelectorAll<HTMLElement>(
    'a,button,input[type=button],input[type=submit],[role=button],span[onclick],div[onclick]'
  )).filter(el => !el.closest('.Zy_ulTop,.Zy_TItle,.questionLi,.stem_answer') &&
    label.test((el instanceof HTMLInputElement ? el.value : el.innerText).replace(/\s/g,'')) && visible(el));
  // 包裹链接的 onclick 容器只算一次，独立入口仍须唯一。
  return matches.filter(el => !matches.some(child=>child!==el && el.contains(child)) &&
    (includeDisabled || !el.closest(':disabled,.disabled,[aria-disabled=true],[inert]')));
}

function button(label: RegExp, root: ParentNode = document) {
  const matches = buttons(label,false,root);
  return matches.length === 1 ? matches[0] : undefined;
}

function questions() {
  return isExamStylePage() ? parseAllExamQuestions() : parseAllQuestions();
}

const submitLabel = /^(提交|提交作业|提交本次作业|提交答案|交卷|提交测验|提交测试|提交练习)$/;
const retryLabel = /^(?:重做|重新作答|重新答题|再做一次|重新测验|重新做题|重新测试)(?:[（(]剩余\d+次[）)])?$/;
const blockedRetry = /剩余(?:可)?(?:重做|作答|答题|测验|提交)?次数[:：]?0(?!\d)|剩余(?:可)?(?:重做|作答|答题)?0次|次数已用完|已截止|已过期|不允许重做|不可重做|无法重做|次数已达上限/;
const frameHidden = () => {
  try {
    return Boolean(window.frameElement && !window.frameElement.getClientRects().length);
  } catch {
    return false;
  }
};
const unsafePage = () => detectVerificationGate(document) || /剩余考试时间/.test(document.body.innerText)
  || /exam-ans|reVersionTest/i.test(location.pathname)
  || frameHidden();

function dialogs() {
  return findVisibleDialogs(document);
}

function questionIdentity(p: ParsedQuestion) {
  const {data,optionInputs} = p;
  if (!p.element.matches('.singleQuesId .TiMu')) return data;
  // 只剔除独立的勾选图标。保留实际选项文字、图像、顺序和页面键。
  const options = data.options.map((o,i)=>{
    const icon = optionInputs[i].label?.querySelector(':scope > i.check_answer, :scope > i.check_answer_dx');
    const mark = icon?.textContent?.trim();
    return mark && /^[✓✔√]$/.test(mark) && o.text.endsWith(mark)
      ? {...o,text:o.text.slice(0,-mark.length).trimEnd()} : o;
  });
  return {...data,options};
}

function answerSnapshot(p: ParsedQuestion) {
  const marked = p.optionInputs.filter(o => (o.input as HTMLInputElement).checked ||
    (o.label ?? o.input).matches('.check_answer,.check_answer_dx') ||
    o.label?.querySelector('.check_answer,.check_answer_dx')).map(o => o.pageKey);
  const value = p.answerInput?.value.trim();
  if (p.data.type === 'single' || p.data.type === 'judge') {
    // addChoice 可以先写 answer<ID> 再更新标记，两者同时存在时必须一致。
    const selected = (value || marked[0])?.toUpperCase();
    if (!selected || marked.length > 1 || (marked.length && marked[0].toUpperCase() !== selected) ||
        p.optionInputs.filter(o=>o.pageKey.toUpperCase() === selected).length !== 1) return null;
    return [value,selected];
  }
  const blanks = p.blankInputs.map(b=>b.value);
  const essay = p.element.querySelector('textarea')?.value;
  const filled = p.data.type === 'blank' ? blanks.length > 0 && blanks.every(b=>b.trim()) :
    p.data.type === 'short' ? value || essay?.trim() :
    p.data.type === 'multiple' && (value || marked.length);
  return filled ? [value,marked,blanks,essay] : null;
}

function pageTextWithoutDialogs(stripDialogs: boolean) {
  let text = document.body.innerText;
  if (stripDialogs) {
    for (const d of dialogs()) {
      const dt = d.innerText?.trim();
      if (dt) text = text.replace(dt, '');
    }
  }
  return text;
}

function fallbackTitle() {
  const heading = Array.from(
    document.querySelectorAll<HTMLElement>('.ZyTop h3, .CeYan h3, .mark_title, .subNav h2, .subNav h3, h2, h3'),
  ).find(el => !el.closest('.TiMu,.questionLi,.singleQuesId,[role=dialog],.layui-layer,.popDiv') && visible(el));
  return heading?.innerText.replace(/\s/g, '') || '';
}

function sheet(stage: 'solve'|'submit'|'confirm' = 'solve') {
  const text = pageTextWithoutDialogs(stage === 'confirm');
  const header = paperHeader(text);
  const hasMeta = header.includes('题量') || header.includes('满分');
  const controls = buttons(submitLabel,stage === 'solve');
  const submit = controls.length === 1 ? controls[0] : undefined;
  if ((stage !== 'confirm' && (!submit || dialogs().length)) || buttons(retryLabel,true).length ||
      submitted(text) || /(?:成绩|得分)\s*[:：]?\s*\d/.test(header)) return;
  const list = questions();
  let paper = readPaper(text);
  let max = paperMax(text);
  if (hasMeta) {
    if (!paper || !max) return;
  } else {
    if (!list.length) return;
    const title = fallbackTitle();
    if (!title) return;
    paper = { title, count: list.length };
    max = 0;
  }
  if (list.length !== paper.count || countDeclaredQuestions() > paper.count ||
      new Set(list.map(p=>p.data.id)).size !== paper.count) return;
  const identity = JSON.stringify([location.href,paper,max,list.map(p=>[questionIdentity(p),p.optionInputs.map(o=>o.pageKey)])]);
  const answers = list.map(answerSnapshot);
  return {...paper,max,submit,identity,answers:answers.every(Boolean) ? JSON.stringify(answers) : undefined};
}

function alreadyCompletedQuiz() {
  if (buttons(submitLabel, true).length || dialogs().length) return false;
  const text = document.body.innerText;
  const header = paperHeader(text);
  if (/未提交|提交失败/.test(header.replace(/\s/g, ''))) return false;
  if (submitted(text) || Boolean(readGrade(text))) return true;
  if (buttons(retryLabel, true).length > 0 &&
      (Boolean(readPaper(text)) || Boolean(paperMax(text)) ||
        Boolean(document.querySelector('.TiMu,.questionLi,.CeYan,.ZyTop,.mark_title')))) {
    return true;
  }
  return false;
}

type Attempt = {
  token:string; frame?:number; round:number; title:string; count:number; max:number;
  identity:string; answers?:string; confirmed:boolean;
  phase:'probed'|'solving'|'filled'|'submitted'|'retrying';
};

// 刷新后后台仍按原 frame 发送 result。新文档没有点击记录，只能读取结果。
function resumedResult(req: Request): Result {
  const {resume,frame,title,round} = req;
  if (!resume || !frame || !Number.isSafeInteger(frame) || frame < 1 || !title || ![1,2].includes(round))
    return end('缺少测验恢复信息');
  const header = paperHeader(document.body.innerText);
  const paper = readPaper(header);
  const max = paperMax(header);
  if (resume.max > 0) {
    if (!paper || !max || dialogs().length || buttons(submitLabel,true).length)
      return wait('等待刷新后的测验结果');
    if (paper.title !== title || paper.count !== resume.count || max !== resume.max)
      return end('刷新后测验信息不符，已停止');
    const grade = readGrade(header);
    if (grade?.max === max) return {status:'complete',message:'刷新后确认得分 '+grade.score+'/'+max};
    if (submitted(header)) return {status:'complete',message:'刷新后已确认提交，不自动重做'};
    return wait('等待明确的提交结果');
  }
  if (dialogs().length || buttons(submitLabel,true).length)
    return wait('等待刷新后的测验结果');
  const titleMatch = header.split('\n').some(line=>line.replace(/\s/g,'') === title);
  if (!titleMatch) return wait('等待刷新后的测验结果');
  if (submitted(header)) return {status:'complete',message:'刷新后已确认提交，不自动重做'};
  return wait('等待明确的提交结果');
}

export function registerChapter() {
  let active: Attempt | undefined;
  let freshDocument = true;
  onMessage('CHAPTER', async (req): Promise<Result> => {
    const run = active;
    if (req.action === 'cancel') {
      freshDocument = false;
      if (run && run.token === req.token) {
        active = undefined;
        if (run.phase === 'solving') stopWholePage();
      }
      return end('已停止');
    }
    if (!req.token || unsafePage()) return end('请人工检查当前页面');
    if (freshDocument && req.action === 'result') return resumedResult(req);
    if (req.action === 'probe') {
      if (req.token.startsWith('peek-')) {
        if (run && run.phase !== 'probed') return wait('测验处理中');
        const page = sheet();
        return page ? {status:'ready',title:page.title,message:'已检测到章节测验'} : wait('等待章节测验');
      }
      freshDocument = false;
      if (req.round !== 1 || (run && run.phase !== 'probed')) return end('已有测验正在处理');
      const page = sheet();
      if (!page) {
        if (alreadyCompletedQuiz()) {
          return {status:'complete',alreadyDone:true,message:'本节测验已完成，自动前往下一节'};
        }
        return wait('等待章节测验加载或检查卷面、旧成绩及提交按钮');
      }
      const {title,count,max,identity} = page;
      active = {token:req.token,title,count,max,identity,phase:'probed',round:1,confirmed:false};
      return {status:'ready',title,message:'已检测到章节测验'};
    }
    if (!run || run.token !== req.token || run.round !== req.round || run.title !== req.title ||
        (run.frame !== undefined && run.frame !== req.frame)) return end('测验会话或轮次已变更，已停止');

    if (req.action === 'result' || req.action === 'retry') {
      const result = req.action === 'result';
      if (run.phase !== (result ? 'submitted' : 'retrying')) return end('测验步骤不匹配');
      const text = document.body.innerText;
      const header = paperHeader(text);
      const titleMatches = header.includes('题量') ? readPaper(header)?.title === run.title :
        header.split('\n').some(line=>line.replace(/\s/g,'') === run.title);
      const popups = dialogs();
      if (popups.length) {
        const dialog = popups[0];
        // “取消”和“提交”两个按钮不能拼成警告语“取消提交”。
        const prompt = readDialogPrompt(dialog);
        const expected = result ? /(?:确定|确认|是否)(?:要|立即)?(?:提交|交卷)/ : /(?:确定|确认|是否)(?:要|立即)?(?:重做|重新作答)/;
        const ok = button(result ? /^(确定|确认|提交|确认提交|确定提交|提交作业|提交答案)$/ : /^(确定|确认|确认重做)$/,dialog);
        const page = result ? sheet('confirm') : undefined;
        const unchanged = result ? page?.identity === run.identity && page.answers === run.answers :
          readGrade(text)?.max === run.max;
        const warning = /未答|漏答|未完成|空题|未作答|未做|未填写|没有(?:作答|答完|完成|填写)|扣分|覆盖|放弃|取消提交|无法|不足/.test(prompt);
        if (unchanged && titleMatches && popups.length === 1 && !warning) {
          if (result && submitted(prompt)) {
            active = undefined;
            return {status:'complete',message:'已确认提交成功，不自动重做'};
          }
          if (!run.confirmed && expected.test(prompt) && ok && (result || !blockedRetry.test(text.replace(/\s/g,'')))) {
            run.confirmed = true;
            ok.click();
          }
        }
        return wait('等待平台确认，请检查弹窗');
      }
      if (!result) {
        const page = sheet();
        if (!page) return wait('等待第二轮题目');
        if (page.title !== run.title || page.count !== run.count || page.max !== run.max) return end('测验已切换');
        run.identity = page.identity;
        run.phase = 'probed';
        return {status:'ready',message:'重新读取题目'};
      }
      if (buttons(submitLabel,true).length) return wait('等待提交完成，请检查是否有确认弹窗');
      const grade = readGrade(text);
      if (!titleMatches || (header.includes('题量') && readPaper(header)?.count !== run.count) ||
          (run.max > 0 && header.includes('满分') && paperMax(header) !== run.max))
        return wait('等待本轮测验结果');
      if (!grade && submitted(header)) {
        active = undefined;
        return {status:'complete',message:'已确认提交，暂无明确成绩，不自动重做'};
      }
      if (run.max === 0 && !grade) {
        if (buttons(retryLabel, true).length > 0 && !/未提交|提交失败/.test(header.replace(/\s/g, ''))) {
          active = undefined;
          return {status:'complete',message:'已确认提交，不自动重做'};
        }
        return wait('等待提交结果确认');
      }
      if (!grade || (run.max > 0 && grade.max !== run.max))
        return wait('等待本轮判分，未确认成绩不会重做');
      const msg = '第' + run.round + '轮得分 ' + grade.score + '/' + grade.max;
      const retry = button(retryLabel);
      if (grade.score === grade.max || run.round === 2 || !retry || blockedRetry.test(text.replace(/\s/g,''))) {
        active = undefined;
        return {status:'complete',message:msg};
      }
      run.phase = 'retrying';
      run.round = 2;
      run.confirmed = false;
      retry.click();
      return {status:'retry',message:msg + '，等待重新作答'};
    }

    const page = sheet(req.action === 'submit' ? 'submit' : 'solve');
    if (!page?.submit || page.identity !== run.identity) {
      if (run.phase === 'filled') active = undefined;
      return end('卷面已变动，已取消提交');
    }
    if (req.action === 'submit') {
      if (run.phase !== 'filled') return end('已阻止重复或过早提交');
      if (!run.answers || run.answers !== page.answers) {
        active = undefined;
        return end('答案已变动，已取消提交');
      }
      run.phase = 'submitted';
      run.confirmed = false;
      page.submit.click();
      return wait('已点击提交，等待平台确认');
    }
    if (req.action !== 'solve' || run.phase !== 'probed') return end('已阻止重复作答');
    run.frame = req.frame;
    run.phase = 'solving';
    const state = await runWholePage(run.round === 2);
    if (active !== run || unsafePage() || state?.phase !== 'done' || state.total !== run.count ||
        state.done !== run.count || state.failed || state.empty)
      return end('未能确认全部题目回填成功，未提交');
    const filled = sheet();
    if (!filled?.answers || filled.identity !== run.identity) return end('题目有变化或答案不完整，未提交');
    run.answers = filled.answers;
    run.phase = 'filled';
    return {status:'ready',title:run.title,resume:{count:run.count,max:run.max},message:'已全部回填，准备提交'};
  });
}

export { bindChapter } from './chapterFlow';
