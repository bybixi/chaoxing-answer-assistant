// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bindChapter, registerChapter } from '../entrypoints/content/chapterQuiz';
import { paperHeader, paperMax, readPaper } from '../entrypoints/content/chapterScore';
import { parseAllExamQuestions } from '../entrypoints/content/parse/exam';
import { fillExamChoice } from '../entrypoints/content/fill/exam';
import type { MessageMap } from '../shared/types/messages';

type Request = MessageMap['CHAPTER']['req'];
type Result = MessageMap['CHAPTER']['res'];
const mocks = vi.hoisted(()=>({register:vi.fn(),run:vi.fn(),send:vi.fn()}));
vi.mock('../shared/messaging',()=>({onMessage:mocks.register,sendToBackground:mocks.send}));
vi.mock('../entrypoints/content/wholePage',()=>({runWholePage:mocks.run,stopWholePage:vi.fn()}));

const title = '事件的关系和运算';
const resume = {count:5,max:100};
const head = '<h2>'+title+'</h2><div>题量：5 满分：100.0</div>';
const done = {phase:'done',total:5,done:5,empty:0,failed:0};
const keys = 'BCDAB';

// 与 chapter-options.spec.ts 相同的 TiMu 结构。所有图像数据都在测试内。
function form(control='<button>提交</button>') {
  const items = Array.from(keys,(_,i)=>{
    const id = 900+i;
    const content = (k:string) => i ? '<img src="data:image/svg+xml,%3Csvg%3E'+id+k+'%3C/svg%3E">' : '文字'+k;
    const rows = Array.from('ABCD',k=>
      '<li onclick="addChoice(this)" class="font-cxsecret before-after"><label class="fl before"><span class="num_option choice'+id+
      '" name="answer'+id+'" data="'+k+'">'+k+'</span></label><a class="fl after">'+content(k)+'</a></li>').join('');
    return '<div class="singleQuesId" id="question'+id+'"><div class="TiMu newTiMu" data="0">'+
      '<div class="Zy_TItle"><i>'+(i+1)+'</i><div class="font-cxsecret fontLabel"><span class="newZy_TItle">【单选题】</span><p>'+
      content('stem')+'</p></div></div><ul class="Zy_ulTop">'+rows+'</ul><input type="hidden" id="answer'+id+
      '"><input type="hidden" id="answertype'+id+'"></div></div>';
  });
  document.body.innerHTML = head+items.join('')+control;
}

function frame() {
  registerChapter();
  const receive: (req:Request)=>Promise<Result> = mocks.register.mock.calls.at(-1)![1];
  return (action:Request['action'], extra:Partial<Request>={}) =>
    receive({action,title,frame:5,round:1,token:'run',...extra});
}

function fill() {
  parseAllExamQuestions().forEach((q,i)=>{q.answerInput!.value=keys[i]});
  return done;
}

beforeEach(()=>{
  vi.stubGlobal('fetch',vi.fn(()=>{throw Error('offline')}));
  vi.stubGlobal('XMLHttpRequest',class {constructor(){throw Error('offline')}});
  vi.spyOn(HTMLElement.prototype,'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
  mocks.run.mockImplementation(async()=>fill());
});
afterEach(()=>{
  vi.useRealTimers();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

async function solve() {
  const send = frame();
  expect((await send('probe')).status).toBe('ready');
  expect((await send('solve')).status).toBe('ready');
  return send;
}

it('五道 TiMu 走真实选择回填，保留独立隐藏域，提交恰好一次',async()=>{
  form();
  const header=paperHeader(document.body.innerText);
  expect(readPaper(header),header).toEqual({title,count:5});
  expect(paperMax(header),header).toBe(100);
  expect(parseAllExamQuestions()).toHaveLength(5);
  const submit=vi.fn();
  document.querySelector('button')!.onclick=submit;
  mocks.run.mockImplementationOnce(async()=>{
    const list = parseAllExamQuestions();
    expect(list.map(p=>p.data.id)).toEqual(['900','901','902','903','904']);
    for (const [i,q] of list.entries()) {
      for (const o of q.optionInputs) {
        o.label!.setAttribute('onclick','/* addChoice(this) */');
        o.label!.onclick=()=>{q.answerInput!.value=o.pageKey};
      }
      expect((await fillExamChoice(q,[keys[i]])).ok).toBe(true);
    }
    expect(list.map(q=>q.answerInput!.value).join('')).toBe(keys);
    return done;
  });
  const send=await solve();
  await send('submit');
  await send('submit');
  expect(submit).toHaveBeenCalledTimes(1);
});

it('回填完成返回刷新所需题量、满分',async()=>{
  form();
  const send=frame();
  await send('probe');
  expect(await send('solve')).toMatchObject({status:'ready',title,resume});
});

it('选中标记延迟出现，答案未变时可以提交',async()=>{
  form();
  const send=await solve();
  document.querySelector('#question900 [data="B"]')!.classList.add('check_answer');
  expect((await send('submit')).status).toBe('wait');
});

it.each(['X','AB','冲突'])('即使回填报告成功也拒绝 TiMu 单选异常值 %s',async value=>{
  form();
  mocks.run.mockImplementationOnce(async()=>{
    fill();
    if(value==='冲突')document.querySelector('[data="A"]')!.classList.add('check_answer');
    else document.querySelector<HTMLInputElement>('#answer900')!.value=value;
    return done;
  });
  const send=frame();
  await send('probe');
  expect((await send('solve')).status).toBe('end');
});

it('选项文字为提交时不能把它当提交按钮',async()=>{
  form('');
  document.querySelector('.after')!.textContent='提交';
  expect((await frame()('probe')).status).not.toBe('ready');
});

it('提交入口在回填后启用，禁用时不点击',async()=>{
  form('<input type="button" disabled value="提交作业">');
  const submit=document.querySelector<HTMLInputElement>('input[type=button]')!;
  const click=vi.fn();
  submit.onclick=click;
  mocks.run.mockImplementationOnce(async()=>{
    fill();
    submit.disabled=false;
    return done;
  });
  const send=await solve();
  expect(click).not.toHaveBeenCalled();
  await send('submit');
  expect(click).toHaveBeenCalledTimes(1);
});

it('题量与满分之间带分隔符的章节标题',()=>{
  const text=title+'\n题量：5 ｜ 满分：100.0 分';
  expect(readPaper(text)).toEqual({title,count:5});
  expect(paperMax(text)).toBe(100);
});

it('选中图标不属于 TiMu 的选项正文或题图',async()=>{
  form();
  mocks.run.mockImplementationOnce(async()=>{
    fill();
    document.querySelector('#question900 li:nth-child(2)')!.insertAdjacentHTML('beforeend','<i class="check_answer">✓</i>');
    return done;
  });
  await solve();
});

it.each(['空','标记冲突','无效选项','换图','换题','验证','考试'])('%s时拒绝提交',async(change)=>{
  form();
  const submit=vi.fn();
  document.querySelector('button')!.onclick=submit;
  const send=await solve();
  const field=document.querySelector<HTMLInputElement>('#answer900')!;
  if(change==='空')field.value='';
  if(change==='标记冲突')document.querySelector('[data="A"]')!.classList.add('check_answer');
  if(change==='无效选项')field.value='X';
  if(change==='换图')document.querySelector('img')!.src='data:image/svg+xml,%3Csvg/%3E';
  if(change==='换题')document.querySelector('.after')!.textContent='新选项';
  if(change==='验证')document.body.insertAdjacentHTML('beforeend','<div class="captcha">验证码</div>');
  if(change==='考试')document.body.insertAdjacentHTML('beforeend','<div>剩余考试时间</div>');
  expect((await send('submit')).status).toBe('end');
  expect(submit).not.toHaveBeenCalled();
});

it('外层绑定点击与内部链接是同一个提交入口，排除题目内同名选项',async()=>{
  form('<div onclick=""><a>提交作业</a></div>');
  document.querySelector('.after')!.textContent='提交作业';
  const submit=vi.fn();
  (document.body.lastElementChild as HTMLElement).onclick=submit;
  const send=await solve();
  await send('submit');
  expect(submit).toHaveBeenCalledTimes(1);
});

it('两个独立的提交入口不可自动选择',async()=>{
  form('<button>提交</button><button>提交作业</button>');
  expect((await frame()('probe')).status).not.toBe('ready');
});

it.each([['您确定要提交作业吗？',1],['还有题目没有作答，是否提交？',0],['是否提交？将扣分',0]] as const)(
  '确认框「%s」仅允许无风险的提交',async(prompt,count)=>{
    form();
    const send=await solve();
    await send('submit');
    document.body.insertAdjacentHTML('beforeend','<div class="layui-layer"><p>'+prompt+'</p><button>取消</button><button>提交</button></div>');
    const confirm=vi.fn();
    document.querySelector<HTMLButtonElement>('.layui-layer button:last-child')!.onclick=confirm;
    await send('result');
    await send('result');
    expect(confirm).toHaveBeenCalledTimes(count);
  });

it.each(['提交成功','已提交，待批阅','作业提交成功！'])('同页出现「%s」无分数也可完成，不消耗重做次数',async(status)=>{
  form();
  const send=await solve();
  await send('submit');
  document.body.innerHTML=head+'<div>'+status+'</div><button>重做</button>';
  const retry=vi.fn();
  document.querySelector('button')!.onclick=retry;
  expect((await send('result')).status).toBe('complete');
  expect(retry).not.toHaveBeenCalled();
});

it('原卷面上的明确成功弹窗只读完成，不点击返回或确认',async()=>{
  form();
  const send=await solve();
  await send('submit');
  document.body.insertAdjacentHTML('beforeend','<div role="dialog"><p>提交成功！</p><button>返回课程</button></div>');
  const click=vi.fn();
  document.querySelector<HTMLButtonElement>('[role=dialog] button')!.onclick=click;
  expect((await send('result')).status).toBe('complete');
  expect(click).not.toHaveBeenCalled();
});

it('顶层收到提交断线后，原帧刷新只读确认低分，切节并恢复连播一次',async()=>{
  vi.useFakeTimers();
  vi.stubGlobal('confirm',()=>true);
  form();
  const main=document.createElement('main');
  main.append(...document.body.childNodes);
  document.body.innerHTML='<ul class="prev_ul"><li class="active">章节测验</li><li>视频</li></ul>';
  document.body.append(main);
  const root=document.body.appendChild(document.createElement('div')).attachShadow({mode:'open'});
  root.innerHTML=['chapter-row','chapter','mixed-note','v-start','v-stop','stop','v-next','start','current']
    .map(k=>'<button id="zd-'+k+'"></button>').join('');
  const submit=vi.fn();
  const retry=vi.fn();
  main.querySelector('button')!.onclick=submit;
  registerChapter();
  const requests: Request[]=[];
  const actions:string[]=[];
  mocks.send.mockImplementation(async(type,p)=>{
    if(type==='CHAPTER'){
      requests.push({...p});
      const receive=mocks.register.mock.calls.at(-1)![1];
      const reply=await receive({...p});
      if(p.action==='submit'){
        main.innerHTML=head+'<div>得分:60/100</div><button>重做</button>';
        main.querySelector('button')!.onclick=retry;
        registerChapter(); // 新文档没有原来的 active 状态
        throw Error('提交后旧文档端口关闭');
      }
      return {...reply,frame:5};
    }
    if(type==='CHAPTER_NEXT'){
      actions.push('next');
      document.querySelector('.prev_ul li.active')!.classList.remove('active');
      document.querySelector('.prev_ul li:last-child')!.classList.add('active');
      return {ok:true};
    }
    if(type==='VIDEO_CMD' && p.action==='start')actions.push('start');
    return {};
  });
  bindChapter(root,()=>false);
  root.querySelector<HTMLButtonElement>('#zd-chapter')!.click();
  await vi.advanceTimersByTimeAsync(5000);
  root.querySelector<HTMLButtonElement>('#zd-stop')!.click();
  expect(requests.map(r=>r.action)).toEqual(['probe','solve','submit','result']);
  expect(requests[3]).toMatchObject({frame:5,title,resume,token:requests[0].token});
  expect(submit).toHaveBeenCalledTimes(1);
  expect(retry).not.toHaveBeenCalled();
  expect(actions).toEqual(['next','start']);
});

it('弹窗链接中的未答警告也必须拦截',async()=>{
  form();
  const send=await solve();
  await send('submit');
  document.body.insertAdjacentHTML('beforeend','<div role="dialog"><a>2题未答</a>是否提交？<button>确定</button></div>');
  const click=vi.fn();
  document.querySelector<HTMLButtonElement>('[role=dialog] button')!.onclick=click;
  await send('result');
  expect(click).not.toHaveBeenCalled();
});

it('提交按钮始终禁用时不点击',async()=>{
  form('<button disabled>提交</button>');
  const click=vi.fn();
  document.querySelector('button')!.onclick=click;
  const send=await solve();
  expect((await send('submit')).status).toBe('end');
  expect(click).not.toHaveBeenCalled();
});

it.each(['提交成功','得分：60/100','已提交，等待批阅'])('整页刷新后只读确认「%s」，不提交、不确认、不重做',async(status)=>{
  document.body.innerHTML=head+'<div>'+status+'</div><button>重做</button>';
  const click=vi.fn();
  document.querySelector('button')!.onclick=click;
  const send=frame();
  expect((await send('result',{resume})).status).toBe('complete');
  expect((await send('submit',{resume})).status).toBe('end');
  expect((await send('retry',{resume,round:2})).status).toBe('end');
  expect(click).not.toHaveBeenCalled();
  expect(mocks.run).not.toHaveBeenCalled();
});

it.each(['旧成绩','待批阅','提交失败','未提交','提交成功后不可修改','缺题量','错标题','错题量','错满分','无帧','无凭据','答题页','弹窗','已取消'])(
  '刷新后拒绝不明确的结果 %s',async(reason)=>{
    const send=frame();
    let html=head+'<div>已提交</div>';
    const req:Partial<Request>={resume};
    if(reason==='旧成绩')html=head+'<div>历史记录 已提交 得分:80</div>';
    if(['待批阅','提交失败','未提交','提交成功后不可修改'].includes(reason))html=head+'<div>'+reason+'</div>';
    if(reason==='缺题量')html='<h2>'+title+'</h2><div>满分:100</div><div>提交成功</div>';
    if(reason==='错标题')html=html.replace(title,title+'二');
    if(reason==='错题量')html=html.replace('题量：5','题量：6');
    if(reason==='错满分')html=html.replace('100.0','120');
    if(reason==='无帧')req.frame=undefined;
    if(reason==='无凭据')req.resume=undefined;
    if(reason==='答题页')html+='<button>提交</button>';
    if(reason==='弹窗')html+='<div role="dialog">是否提交？<button>确定</button></div>';
    if(reason==='已取消')await send('cancel');
    document.body.innerHTML=html;
    const click=vi.fn();
    document.querySelectorAll('button').forEach(b=>b.onclick=click);
    expect((await send('result',req)).status).not.toBe('complete');
    expect(click).not.toHaveBeenCalled();
  });
