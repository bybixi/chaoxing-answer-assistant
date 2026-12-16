// @vitest-environment happy-dom
import {it, expect, vi, afterEach} from 'vitest';
import {readGrade, readPaper} from '../entrypoints/content/chapterScore';
import {normalizeAnswer,validateAnswer} from '../shared/ai/validate';
import {parseAllExamQuestions} from '../entrypoints/content/parse/exam';
import {registerChapter,bindChapter} from '../entrypoints/content/chapterQuiz';

const mock = vi.hoisted(()=>({send:vi.fn(),register:vi.fn(),run:vi.fn()}));
vi.mock('../shared/messaging',()=>({sendToBackground:mock.send,onMessage:mock.register}));
vi.mock('../entrypoints/content/wholePage',()=>({runWholePage:mock.run,stopWholePage:vi.fn()}));

afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks();vi.unstubAllGlobals();vi.clearAllMocks()});
it('只使用明确总分，不把满分或待批阅当作成绩',()=>{
  expect(readPaper('练习题\n事件的关系和运算\n题量: 5   满分: 100.0')).toEqual({title:'事件的关系和运算',count:5});
  expect(readGrade('满分:100')).toBeUndefined();
  expect(readGrade('满分:100\n待批阅\n得分:0')).toBeUndefined();
  expect(readGrade('得分: 80/100')).toEqual({score:80,max:100});
  expect(readGrade('成绩:18\n满分:20')).toEqual({score:18,max:20});
  expect(readGrade('满分:100\n得分:10\n得分:20')).toBeUndefined();
});
const question = '<div class="questionLi"><h3 class="mark_name">【单选题】AB表示</h3><ul class="stem_answer"><li><span class="num_option">A</span>同时</li><li><span class="num_option">B</span>至少一个</li></ul></div>';
it('无原生 input 的章节单选，兼容 answers，拒绝多选',()=>{
  document.body.innerHTML=question;
  const q=parseAllExamQuestions()[0].data;
  expect(q.type).toBe('single');
  expect(q.options.map(o=>o.key)).toEqual(['A','B']);
  expect(validateAnswer(q,normalizeAnswer({answers:['Ａ']},q)).ok).toBe(true);
  expect(validateAnswer(q,normalizeAnswer({answers:['A','B']},q)).ok).toBe(false);
});

it.each([[100,1,1],[80,2,1],[null,1,0],[-1,0,0]])('首轮 %s 分：提交次数与恢复连播',async(score,attempts,next)=>{
  vi.useFakeTimers();
  vi.stubGlobal('confirm',()=>true);
  vi.spyOn(HTMLElement.prototype,'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
  document.body.innerHTML='<ul class="prev_ul"><li class="active">2 章节测验</li></ul><main></main>';
  const host=document.createElement('div');
  document.body.append(host);
  const root=host.attachShadow({mode:'open'});
  root.innerHTML=['chapter-row','chapter','mixed-note','v-start','v-stop','stop','v-next','start','current'].map(k=>'<button id="zd-'+k+'"></button>').join('');
  const main=document.querySelector('main')!;
  let submits=0,nav=0,resumes=0;
  const play=()=>{
    main.innerHTML='<div>事件运算</div><div>题量:1 满分:100</div>'+question+'<button>提交</button>';
    main.querySelector('button')!.onclick=()=>{
      submits++;
      main.innerHTML='<div>事件运算</div><div>满分:100</div><div>'+(score===null?'待批阅':'得分:'+score)+'</div><button>重做</button>';
      main.querySelector('button')!.onclick=play;
    };
  };
  play();
  registerChapter();
  const handler=mock.register.mock.calls[0][1];
  mock.run.mockImplementation(async()=>{
    if(score!==-1)main.querySelector('.num_option')!.classList.add('check_answer');
    return {phase:'done',total:1,done:score===-1?0:1,empty:score===-1?1:0};
  });
  mock.send.mockImplementation(async(type,p)=>{
    if(type==='CHAPTER')return {...await handler({...p}),frame:5};
    if(type==='CHAPTER_NEXT'){nav++;document.querySelector('li')!.textContent='视频';return {ok:true}}
    if(type==='VIDEO_CMD' && p.action==='start')resumes++;
    return {};
  });
  bindChapter(root,()=>false);
  root.querySelector<HTMLButtonElement>('#zd-chapter')!.click();
  await vi.advanceTimersByTimeAsync(70000);
  root.querySelector<HTMLButtonElement>('#zd-stop')!.click();
  expect(submits,root.querySelector('#zd-mixed-note')!.textContent!).toBe(attempts);
  expect(nav).toBe(next);
  expect(resumes).toBe(next);
  if(attempts===2)expect(mock.run.mock.calls).toEqual([[false],[true]]);
});

it.each(['上次 成绩:80/100','历史记录\n得分:60/100','未评分\n得分:0/100',
  '满分:100%\n得分:50','满分:100\n得分:80 / 待定','满分:100\n得分:80/90',
  '满分:100\n【简答题】\n得分:10'])('拒绝不可信成绩 %s',text=>{
  expect(readGrade(text)).toBeUndefined();
});

const form = '<div>事件运算</div><div>题量:1 满分:100</div>'+question+'<button>提交</button>';
const done = {phase:'done',total:1,done:1,failed:0,empty:0};
function setupFrame() {
  vi.spyOn(HTMLElement.prototype,'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
  document.body.innerHTML=form;
  registerChapter();
  const handler=mock.register.mock.calls[0][1];
  mock.run.mockImplementation(async()=>{
    document.querySelector('.num_option')!.classList.add('check_answer');
    return done;
  });
  return (action:string,extra={})=>handler({action,token:'one',title:'事件运算',frame:5,round:1,...extra});
}

it('探测后同名换题不启动，回填中换选项不提交',async()=>{
  const send=setupFrame();
  await send('probe');
  document.querySelector('h3')!.textContent='【单选题】另一个问题';
  expect((await send('solve')).status).toBe('end');
  expect(mock.run).not.toHaveBeenCalled();
  await send('probe');
  mock.run.mockImplementationOnce(async()=>{
    document.querySelector('.num_option')!.classList.add('check_answer');
    document.querySelector('li')!.append('选项改变');
    return done;
  });
  expect((await send('solve')).status).toBe('end');
  expect((await send('submit')).status).toBe('end');
});

it('回填未选中时即使任务报告成功也不提交',async()=>{
  const send=setupFrame();
  await send('probe');
  mock.run.mockResolvedValueOnce(done);
  expect((await send('solve')).status).toBe('end');
});

it.each(['图片','选项'])('回填后修改%s不能提交，恢复后也不能复用旧提交',async(kind)=>{
  const send=setupFrame();
  await send('probe');
  await send('solve');
  const node = kind==='图片' ? new Image() : document.createTextNode('改变');
  if (node instanceof HTMLImageElement) node.src='https://p.ananas.chaoxing.com/star3/origin/changed';
  document.querySelector('li')!.append(node);
  expect((await send('submit')).status).toBe('end');
  node.remove();
  expect((await send('submit')).status).toBe('end');
});

it.each(['剩余重做次数：0','次数已用完','已截止'])('不点击受限的重做入口 %s',async(reason)=>{
  const send=setupFrame();
  await send('probe');
  await send('solve');
  await send('submit');
  document.body.innerHTML='<div>事件运算</div><div>得分:80/100</div><div>'+reason+'</div><button>重做</button>';
  const retry=vi.fn();
  document.querySelector('button')!.onclick=retry;
  expect((await send('result')).status).toBe('complete');
  expect(retry).not.toHaveBeenCalled();
});

it('取消后迟到的回填、提交、成绩与确认均失效',async()=>{
  const send=setupFrame();
  await send('probe');
  let finish!:()=>void;
  mock.run.mockImplementationOnce(()=>new Promise(resolve=>{finish=()=>resolve(done)}));
  const solving=send('solve');
  expect((await send('solve')).status).toBe('end');
  await send('cancel');
  document.querySelector('.num_option')!.classList.add('check_answer');
  finish();
  expect((await solving).status).toBe('end');
  expect((await send('submit')).status).toBe('end');
  document.body.innerHTML='<div>事件运算</div><div role="dialog">是否提交<button>确定</button></div>';
  const click=vi.fn();
  document.querySelector('button')!.onclick=click;
  await send('result');
  expect(click).not.toHaveBeenCalled();
});

it('旧成绩和相似标题不触发重做，跨帧或重复消息不产生额外点击',async()=>{
  const send=setupFrame();
  document.body.insertAdjacentHTML('afterbegin','<div>得分:70/100</div>');
  expect((await send('probe')).status).toBe('wait');
  document.body.innerHTML=form;
  const submit=vi.fn();
  document.querySelector('button')!.onclick=submit;
  await send('probe');
  await send('solve');
  await send('submit',{frame:6});
  await send('submit',{round:2});
  await send('submit',{token:'other'});
  expect(submit).not.toHaveBeenCalled();
  await send('submit');
  await send('submit');
  expect(submit).toHaveBeenCalledTimes(1);
  document.body.innerHTML='<div>事件运算二</div><div>得分:80/100</div><button>重做</button>';
  const retry=vi.fn();
  document.querySelector('button')!.onclick=retry;
  expect((await send('result')).status).toBe('wait');
  document.querySelector('div')!.textContent='事件运算';
  await send('result',{token:'other'});
  expect(retry).not.toHaveBeenCalled();
  expect((await send('result')).status).toBe('retry');
  await send('result');
  expect(retry).toHaveBeenCalledTimes(1);
});

it('不确认缺答或扣分提示，正常提交弹窗只确认一次',async()=>{
  const send=setupFrame();
  await send('probe');
  await send('solve');
  await send('submit');
  document.body.insertAdjacentHTML('beforeend','<div role="dialog"><span>未答，提交扣分，是否提交？</span><button>确定</button></div>');
  const click=vi.fn();
  document.querySelector<HTMLButtonElement>('[role=dialog] button')!.onclick=click;
  await send('result');
  expect(click).not.toHaveBeenCalled();
  document.querySelector('[role=dialog] span')!.textContent='是否提交？';
  await send('result');
  await send('result');
  expect(click).toHaveBeenCalledTimes(1);
});

it.each(['停止','换帧','切视频'])('联动中%s后不再提交或切节',async(mode)=>{
  vi.useFakeTimers();
  vi.stubGlobal('confirm',()=>true);
  document.body.innerHTML='<ul class="prev_ul"><li class="active">视频</li></ul><div class="ans-job"><span class="ans-job-title">章节测验</span></div>';
  const root=document.body.appendChild(document.createElement('div')).attachShadow({mode:'open'});
  root.innerHTML=['chapter-row','chapter','mixed-note','v-start','v-stop','stop','v-next','start','current'].map(k=>'<button id="zd-'+k+'"></button>').join('');
  const actions:string[]=[];
  mock.send.mockImplementation(async(type,p)=>{
    if(type==='VIDEO_CMD') actions.push(p.action);
    if(type==='CHAPTER_NEXT') actions.push('next');
    if(type==='CHAPTER'){
      actions.push(p.action);
      if(p.action==='solve'){
        if(mode==='停止')root.querySelector<HTMLButtonElement>('#zd-v-stop')!.click();
        if(mode==='切视频')document.querySelector('li')!.textContent='视频';
        return {status:'ready',frame:mode==='换帧'?6:5};
      }
      return {status:'ready',frame:5,title:'事件运算'};
    }
    return {};
  });
  bindChapter(root,()=>false);
  root.querySelector<HTMLButtonElement>('#zd-chapter')!.click();
  await vi.advanceTimersByTimeAsync(500);
  expect(actions).toEqual(['start']);
  document.querySelector('li')!.textContent='章节测验';
  await vi.advanceTimersByTimeAsync(3000);
  expect(actions).toEqual(['start','stop','probe','solve','cancel','stop']);
});
