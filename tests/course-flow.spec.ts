// @vitest-environment happy-dom
import {afterEach, beforeEach, it, vi, expect} from 'vitest';
import {bindChapter} from '../entrypoints/content/chapterFlow';
const send = vi.hoisted(()=>vi.fn());
vi.mock('../shared/messaging',()=>({sendToBackground:send}));
let root:ShadowRoot, chapter:HTMLElement;
const actions:string[]=[];
let next=0;
let moved=false;
let reloaded=false;
let armed=false;
let lastResume:unknown;
let loaded:string[]|undefined;
const video=()=>{ chapter.textContent='下一节视频';chapter.id='dct3'; };
beforeEach(()=>{
  vi.useFakeTimers();
  vi.stubGlobal('confirm',vi.fn(()=>true));
  send.mockReset();
  actions.length=0; next=0; moved=false; reloaded=false; armed=false; lastResume=undefined;loaded=undefined;
  document.body.innerHTML='<ul class="prev_ul"><li class="active" id="dct2">章节测验</li></ul>';
  chapter=document.querySelector('li')!;
  root=document.body.appendChild(document.createElement('section')).attachShadow({mode:'open'});
  root.innerHTML=['chapter-row','chapter','mixed-note','v-start','v-stop','stop','v-next','start','current']
    .map(n=>'<button id="zd-'+n+'"></button>').join('');
  send.mockImplementation(async(type,p)=>{
    if(type==='MIXED_FLOW'){
      if(p.action==='restore')return {seen:loaded};
      armed=p.action==='running';
      return {};
    }
    if(type==='VIDEO_CMD'){actions.push(p.action);return {ok:true};}
    if(type==='CHAPTER_NEXT'){next++; video();return {ok:true};}
    if(type==='CHAPTER'){
      actions.push(p.action);
      const res={title:'本地模拟测验',frame:7,message:'测试'};
      if(p.action==='submit'){
        if(reloaded)throw Error('message port closed');
        return {...res,status:'wait'};
      }
      if(p.action==='result'){
        lastResume=p.resume;
        if(moved)video();
        return {...res,status:'complete'};
      }
      return {...res,status:'ready',resume:{count:5,max:100}};
    }
    return {};
  });
});
afterEach(()=>{
  root.querySelector<HTMLButtonElement>('#zd-v-stop')?.click();
  vi.clearAllTimers();vi.useRealTimers();vi.unstubAllGlobals();
});
function begin(){
  bindChapter(root,()=>false);
  root.querySelector<HTMLButtonElement>('#zd-chapter')!.click();
}
it('提交时消息通道断开，仅核对结果，不能再次提交',async()=>{
  reloaded=true;
  begin();
  await vi.advanceTimersByTimeAsync(6000);
  expect(actions).toEqual(['stop','probe','solve','submit','result','start']);
  expect(lastResume).toEqual({count:5,max:100});
  expect(next).toBe(1);
});
it('成绩回执同时平台已自动切到视频，不能再切走或停住',async()=>{
  moved=true;
  begin();
  await vi.advanceTimersByTimeAsync(6000);
  expect(next).toBe(0);
  expect(actions.at(-1)).toBe('start');
});
it('跨章节重新加载时仅恢复已授权的联动，停止后撤销',async()=>{
  video(); loaded=['previous'];
  bindChapter(root,()=>false);
  await vi.advanceTimersByTimeAsync(3000);
  expect(actions).toEqual(['start']);
  expect(confirm).not.toHaveBeenCalled();
  expect(armed).toBe(true);
  root.querySelector<HTMLButtonElement>('#zd-v-stop')!.click();
  expect(armed).toBe(false);
});
it('用户取消启动时不会回填、提交或保存授权',async()=>{
  vi.mocked(confirm).mockReturnValue(false);
  begin();
  await vi.advanceTimersByTimeAsync(30000);
  expect(actions).toEqual([]);
  expect(armed).toBe(false);
});

