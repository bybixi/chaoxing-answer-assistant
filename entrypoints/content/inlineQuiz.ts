import {sendToBackground} from '../../shared/messaging';
import {validateAnswer} from '../../shared/ai/validate';
import {detectVerificationGate} from '../../shared/videoUtils';
import {readInlineQuestion} from './inlineQuestion';

type Sheet = NonNullable<ReturnType<typeof readInlineQuestion>>;
const sleep = (ms:number) => new Promise<void>(resolve=>setTimeout(resolve,ms));
const selected = (page:Sheet) => page.choices.filter(o=>o.input.checked).map(o=>o.key).sort().join('|');
const visible = (el:HTMLElement) => el.isConnected && !el.closest('[hidden],[aria-hidden=true]') &&
  el.getClientRects().length>0 && !/hidden|collapse/.test(getComputedStyle(el).visibility) && getComputedStyle(el).display!=='none';

export function createInlineQuiz(video:()=>HTMLVideoElement|null, notify:(message:string)=>void,
  resume:(v:HTMLVideoElement)=>Promise<void>) {
  let epoch=0;
  let running=false;
  let held=false;
  let last='';
  let ready=false;
  const inspect=()=>{
    const v=video();
    if (!v?.isConnected) return null;
    return readInlineQuestion(v);
  };
  const report=(message:string,status:'solve'|'done'|'error'|'stopped')=>{
    notify(message);
    void sendToBackground('ENGINE_STATE',{
      active:status==='solve',phase:status,total:1,cursor:status==='solve'?0:1,
      done:status==='done'?1:0,failed:status==='error'?1:0,empty:0,message,
    }).catch(()=>{});
  };
  function cancel() {
    epoch++;
    if (running) report('视频弹题已停止','stopped');
    running=held=ready=false;
    last='';
  }

  async function answer(automatic:boolean) {
    const v=video();
    const sheet=inspect();
    if (!sheet || !v || running || detectVerificationGate(document)) return false;
    const identity=JSON.stringify(sheet.question);
    if (automatic && last===identity) return false;
    last=identity;
    const ticket=++epoch;
    running=held=true;
    const valid=()=>ticket===epoch && video()===v && v.isConnected;
    const fail=(reason:string)=>{
      if (valid()) report('视频弹题 · '+reason,'error');
      return false;
    };
    const unchanged=()=>{
      if (!valid() || detectVerificationGate(document)) return null;
      const now=inspect();
      if (now?.root!==sheet.root || JSON.stringify(now.question)!==identity) return null;
      return now;
    };
    try {
      const before=selected(sheet);
      if (automatic && before) return fail('已有选择，请手动确认');
      report('视频弹题 · 正在作答','solve');
      const result=await sendToBackground('ANSWER_ONE',{question:sheet.question});
      const answer=result.answer;
      if (!answer || !validateAnswer(sheet.question,answer).ok || !answer.selections?.length)
        return fail('未获得可靠答案，未提交');
      let current=unchanged();
      if (!current || selected(current)!==before) return fail('题目或选项已变化，未提交');
      const target=new Set(answer.selections);
      if (target.size!==answer.selections.length) return fail('选项重复，未提交');
      for (const {key} of sheet.choices) {
        current=unchanged();
        const choice=current?.choices.find(o=>o.key===key);
        if (!choice || choice.input.disabled) return fail('选项不可用，未提交');
        if (choice.input.checked!==target.has(key) && (target.has(key) || choice.input.type==='checkbox'))
          choice.input.click();
      }
      await sleep(150);
      current=unchanged();
      if (!current || selected(current)!==[...target].sort().join('|')) return fail('选择未生效，未提交');
      if (!automatic) {
        report('视频弹题 · 已填入，请核对后手动提交','done');
        held=false;
        return true;
      }
      const disabled=(el:HTMLElement)=>!visible(el) || !!el.closest(':disabled,.disabled,[inert],[aria-disabled=true]');
      for(let retry=0;retry<20 && disabled(current.submit);retry++){
        await sleep(150);
        current=unchanged();
        if (!current || selected(current)!==[...target].sort().join('|')) return fail('选项已变化，未提交');
      }
      if (disabled(current.submit))
        return fail('提交按钮不可用，请手动检查');
      current.submit.click();
      notify('视频弹题 · 已点击提交，等待播放器反馈');
      let continued=false;
      for (let n=0;n<45;n++) {
        await sleep(200);
        if (!valid()) return false;
        if (detectVerificationGate(document)) return fail('需要人工验证');
        const root=sheet.root;
        const text=visible(root) ? root.textContent?.replace(/\s/g,'') ?? '' : '';
        if (/回答错误|答题错误|答错了|回答不正确|重新作答|再答一次|提交失败/.test(text)) return fail('平台未通过，请手动处理');
        const next=inspect();
        if (next && JSON.stringify(next.question)!==identity) {
          report('视频弹题 · 已进入下一题','done');
          held=false;
          return true;
        }
        const removed=!visible(root) || (root.matches('.video-js') && !current.submit.isConnected &&
          current.choices.every(choice=>!choice.input.isConnected));
        if (removed && !next) {
          await sleep(250);
          if (!valid() || detectVerificationGate(document)) return fail('已暂停，请人工确认');
          if (inspect()) continue;
          report('视频弹题 · 题层已关闭','done');
          held=false;
          if (v.paused && !v.ended) await resume(v);
          return true;
        }
        if (!continued && /回答正确|答对了|提交成功/.test(text)) {
          const buttons=[...root.querySelectorAll<HTMLElement>('button,a,[role=button]')]
            .filter(el=>visible(el) && /^(继续播放|继续学习|继续观看)$/.test(el.textContent?.trim() ?? ''));
          if (buttons.length===1) {continued=true;buttons[0].click();}
        }
        if (!v.paused && !next) {
          held=false;
          report('视频弹题 · 播放器已继续播放','done');
          return true;
        }
      }
      return fail('未确认提交结果，请检查播放器');
    } catch {
      return fail('请求或播放失败，请手动检查');
    } finally {
      if (valid()) {
        running=false;
        if (automatic && !held && ready) queueMicrotask(scan);
      }
    }
  }
  function scan(){
    if (!ready || held || running || !video()?.paused) return;
    const page=inspect();
    if (page && !detectVerificationGate(document)) void answer(true);
  }
  return {
    cancel, scan, answer,
    enable(value:boolean){ready=value;if(value)scan();},
    present:()=>!!inspect(),
    blocked:()=>held || running || !!inspect(),
    playing(){if(!running && !inspect()) held=false;},
  };
}

