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
  mock.run.mockResolvedValue({phase:'done',total:1,done:score===-1?0:1,empty:score===-1?1:0});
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
