// @vitest-environment happy-dom
import {expect,vi,it,beforeEach,afterEach} from 'vitest';
import {startVideoHelper} from '../entrypoints/content/video';

const mock=vi.hoisted(()=>({handlers:new Map<string,any>(),solve:vi.fn(),send:vi.fn()}));
vi.mock('../shared/messaging',()=>({
  onMessage:(key:string,handler:any)=>mock.handlers.set(key,handler),
  sendToBackground:async(key:string,data:any)=>{
    mock.send(key,data);
    return key==='ANSWER_ONE' ? mock.solve(data.question) : {ok:true};
  },
}));
let v:HTMLVideoElement, play:ReturnType<typeof vi.fn>, paused:boolean;
let submit:ReturnType<typeof vi.fn>;
const cmd=(action:string,mixed=true)=>mock.handlers.get('VIDEO_CMD')({action,mixed});
function overlay(stem='本地测试选择哪些字母？'){
  const div=document.createElement('div');
  div.className='ans-videoquiz';
  div.innerHTML='<h3>多选题</h3><p>'+stem+'</p>'+[...'ABCD'].map(k=>'<label><input type="checkbox">'+k+'、选项'+k+'</label>').join('')+'<button>提交</button>';
  v.parentElement!.appendChild(div);
  div.querySelector('button')!.onclick=()=>submit(div);
  paused=true;
  v.dispatchEvent(new Event('pause'));
  return div;
}
const tick=async(ms=1200)=>{await vi.advanceTimersByTimeAsync(ms);};
beforeEach(async()=>{
  vi.useFakeTimers();
  mock.solve.mockReset();mock.send.mockClear();
  vi.spyOn(HTMLElement.prototype,'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
  document.body.innerHTML='<div class="video-js"><video></video></div>';
  v=document.querySelector('video')!;
  paused=true;
  vi.spyOn(v,'paused','get').mockImplementation(()=>paused);
  vi.spyOn(v,'readyState','get').mockReturnValue(4);
  play=vi.fn(async()=>{paused=false;v.dispatchEvent(new Event('play'));});
  vi.spyOn(v,'play').mockImplementation(()=>play());
  vi.spyOn(v,'pause').mockImplementation(()=>{paused=true;});
  mock.solve.mockImplementation(async q=>({answer:{questionId:q.id,selections:['A','C','D']}}));
  submit=vi.fn(el=>el.remove());
  startVideoHelper();
});
afterEach(async()=>{
  await cmd('stop');
  window.dispatchEvent(new Event('pagehide'));
  document.body.innerHTML='';
  vi.clearAllTimers();vi.useRealTimers();vi.restoreAllMocks();
});
it('播放中出现四选项多选题，勾选 ACD，提交一次并恢复原片',async()=>{
  await cmd('start');
  const el=overlay();
  await tick(3000);
  expect([...el.querySelectorAll('input')].map(o=>o.checked)).toEqual([true,false,true,true]);
  expect(submit).toHaveBeenCalledOnce();
  expect(play).toHaveBeenCalledTimes(2);
  expect(mock.send.mock.calls.some(([k])=>k==='VIDEO_ENDED')).toBe(false);
});
it('连续两道不同弹题不能跳过第二道',async()=>{
  await cmd('start');
  submit.mockImplementationOnce(el=>{el.remove();overlay('新的第二题？');});
  overlay();
  await tick(5000);
  expect(submit).toHaveBeenCalledTimes(2);
  expect(mock.solve).toHaveBeenCalledTimes(2);
  expect(paused).toBe(false);
});
it('页面延迟启用提交按钮时等待选项稳定',async()=>{
  await cmd('start');
  const el=overlay();
  const button=el.querySelector('button')!;
  button.disabled=true;
  setTimeout(()=>button.disabled=false,700);
  await tick(3000);
  expect(submit).toHaveBeenCalledOnce();
  expect(paused).toBe(false);
});
it('暂停时已有弹题，不先强行播放，答完后启动',async()=>{
  overlay();
  const reply=await cmd('start');
  expect(reply.waitingQuiz).toBe(true);
  expect(play).not.toHaveBeenCalled();
  await tick(3000);
  expect(submit).toHaveBeenCalledOnce();
  expect(play).toHaveBeenCalledOnce();
});
it('手动填入播放器题目不代为提交',async()=>{
  const el=overlay();
  const pending=mock.handlers.get('VIDEO_INLINE')('fill');
  await tick(2000);
  expect((await pending).filled).toBe(true);
  expect(el.querySelectorAll(':checked')).toHaveLength(3);
  expect(submit).not.toHaveBeenCalled();
  expect(play).not.toHaveBeenCalled();
});
it.each(['停止','验证','换题','用户修改'])('模型返回前发生%s，停止自动提交',async(mode)=>{
  await cmd('start');
  let finish!:()=>void;
  mock.solve.mockImplementationOnce(q=>new Promise(resolve=>{finish=()=>resolve({answer:{questionId:q.id,selections:['A','C']}});}));
  const el=overlay();
  await tick();
  expect(mock.solve).toHaveBeenCalledOnce();
  if(mode==='停止') await cmd('stop');
  if(mode==='验证') document.body.insertAdjacentHTML('beforeend','<div role="dialog">安全验证</div>');
  if(mode==='换题') el.querySelector('p')!.textContent='新题目';
  if(mode==='用户修改') el.querySelector('input')!.checked=true;
  finish();
  await tick(3000);
  expect(submit).not.toHaveBeenCalled();
  expect(paused).toBe(true);
});
it.each(['无答案','答错','无回执','未选中','仅播放'])('%s不越过遮罩，也不重复提交',async mode=>{
  await cmd('start',mode!=='仅播放');
  submit.mockImplementation(el=>{if(mode==='答错') el.innerHTML='<div>回答错误，请重试</div>';});
  if(mode==='无答案') mock.solve.mockResolvedValue({answer:null});
  const el=overlay();
  if(mode==='未选中') el.querySelector('input')!.onclick=e=>e.preventDefault();
  await tick(16000);
  expect(submit).toHaveBeenCalledTimes(['答错','无回执'].includes(mode)?1:0);
  expect(mock.solve).toHaveBeenCalledTimes(mode==='仅播放'?0:1);
  expect(paused).toBe(true);
});

