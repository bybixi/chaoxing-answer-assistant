// @vitest-environment happy-dom
import {it,expect,vi,afterEach} from 'vitest';
import {startVideoHelper} from '../entrypoints/content/video';
const register=vi.hoisted(()=>vi.fn());
const send=vi.hoisted(()=>vi.fn(async(_type:string,_payload:unknown)=>({ok:true})));
vi.mock('../shared/messaging',()=>({onMessage:register,sendToBackground:send}));
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers();document.body.innerHTML=''});
async function player() {
  vi.useFakeTimers();
  document.body.innerHTML='<video></video>';
  const v=document.querySelector('video')!;
  let paused=true;
  vi.spyOn(document,'hidden','get').mockReturnValue(false);
  vi.spyOn(v,'paused','get').mockImplementation(()=>paused);
  vi.spyOn(v,'currentTime','get').mockReturnValue(42);
  vi.spyOn(v,'readyState','get').mockReturnValue(4);
  const play=vi.spyOn(v,'play').mockImplementation(async()=>{paused=false});
  vi.spyOn(v,'pause').mockImplementation(()=>{paused=true});
  startVideoHelper();
  const probe=register.mock.calls.findLast(([type])=>type==='VIDEO_PROBE')![1];
  const cmd=register.mock.calls.at(-1)![1];
  await cmd({action:'start'});
  return {v,play,probe,cmd};
}
it('探测直接读取进度和结束状态，验证弹窗出现立即暂停',async()=>{
  const {v,probe}=await player();
  expect(probe()).toMatchObject({attached:true,playing:true,ready:true,currentTime:42,ended:false,blocked:false});
  document.body.insertAdjacentHTML('beforeend','<div role="dialog">人脸识别</div>');
  expect(probe().blocked).toBe(true);
  expect(v.paused).toBe(true);
  vi.spyOn(v,'ended','get').mockReturnValue(true);
  expect(probe().ended).toBe(true);
});
it('前台主动暂停保持到用户重新播放，延迟探测不恢复',async()=>{
  const {v,probe,play}=await player();
  v.pause();v.dispatchEvent(new Event('pause'));
  await vi.advanceTimersByTimeAsync(60000);
  expect(probe()).toMatchObject({manualPaused:true,playing:false});
  expect(play).toHaveBeenCalledTimes(1);
  await v.play();v.dispatchEvent(new Event('play'));
  expect(probe().manualPaused).toBe(false);
});
it('旧 ended 事件到达时播放器已在播放，不报告完成',async()=>{
  const {v}=await player();
  send.mockClear();
  v.dispatchEvent(new Event('ended'));
  expect(send.mock.calls.some(([type])=>type==='VIDEO_ENDED')).toBe(false);
});
it.each(['stop','pause','ended','replacement'])('探测后发生 %s 时迟到的恢复命令不能重新播放',async mode=>{
  const {v,probe,cmd,play}=await player();
  const resumeInstance=probe().instance;
  if (mode==='stop') await cmd({action:'stop'});
  if (mode==='pause') {v.pause();v.dispatchEvent(new Event('pause'));}
  if (mode==='ended') vi.spyOn(v,'ended','get').mockReturnValue(true);
  if (mode==='replacement') v.remove();
  await cmd({action:'start',resumeInstance});
  expect(play).toHaveBeenCalledTimes(1);
});
it('无源超时不调用 play，补源后可重新启动',async()=>{
  vi.useFakeTimers();
  document.body.innerHTML='<video></video>';
  const v=document.querySelector('video')!;
  const play=vi.spyOn(v,'play').mockResolvedValue();
  startVideoHelper();
  const cmd=register.mock.calls.at(-1)![1];
  const first=cmd({action:'start'});
  await vi.advanceTimersByTimeAsync(13000);
  expect(play).not.toHaveBeenCalled();
  expect((await first).playing).toBe(false);
  vi.spyOn(v,'readyState','get').mockReturnValue(4);
  vi.spyOn(v,'paused','get').mockReturnValue(false);
  expect((await cmd({action:'start'})).playing).toBe(true);
});
it('两次 play 失败后延时重试能恢复',async()=>{
  vi.useFakeTimers();
  document.body.innerHTML='<video></video>';
  const v=document.querySelector('video')!;
  vi.spyOn(v,'readyState','get').mockReturnValue(4);
  let paused=true;
  vi.spyOn(v,'paused','get').mockImplementation(()=>paused);
  const play=vi.spyOn(v,'play').mockRejectedValueOnce(Error('loading')).mockRejectedValueOnce(Error('loading'))
    .mockImplementation(async()=>{paused=false});
  startVideoHelper();
  const result=register.mock.calls.at(-1)![1]({action:'start'});
  await vi.advanceTimersByTimeAsync(600);
  expect((await result).playing).toBe(true);
  expect(play).toHaveBeenCalledTimes(3);
});
it('首次 play 超时后迟到的拒绝不干扰已成功的重试',async()=>{
  vi.useFakeTimers();
  document.body.innerHTML='<video></video>';
  const v=document.querySelector('video')!;
  vi.spyOn(v,'readyState','get').mockReturnValue(4);
  let paused=true;
  vi.spyOn(v,'paused','get').mockImplementation(()=>paused);
  let reject!: (error:Error)=>void;
  const play=vi.spyOn(v,'play').mockImplementationOnce(()=>new Promise<void>((_,r)=>reject=r))
    .mockImplementation(async()=>{paused=false});
  startVideoHelper();
  const result=register.mock.calls.at(-1)![1]({action:'start',muted:false});
  await vi.advanceTimersByTimeAsync(8600);
  expect((await result).playing).toBe(true);
  reject(Error('late'));
  await vi.advanceTimersByTimeAsync(0);
  expect(play).toHaveBeenCalledTimes(2);
  expect(v.muted).toBe(false);
});
it('等待源期间停止，后续补源也不恢复',async()=>{
  vi.useFakeTimers();
  document.body.innerHTML='<video></video>';
  const v=document.querySelector('video')!;
  const play=vi.spyOn(v,'play').mockResolvedValue();
  startVideoHelper();
  const cmd=register.mock.calls.at(-1)![1];
  const pending=cmd({action:'start'});
  await cmd({action:'stop'});
  vi.spyOn(v,'readyState','get').mockReturnValue(4);
  await vi.advanceTimersByTimeAsync(300);
  expect((await pending).playing).toBe(false);
  expect(play).not.toHaveBeenCalled();
});
it.each(['hidden','visible','stop','gate','ended','manual-before-switch','blur-first'])('video pause %s',async mode=>{
  vi.useFakeTimers();
  document.body.innerHTML='<video></video>';
  const v=document.querySelector('video')!;
  let paused=true;
  vi.spyOn(v,'paused','get').mockImplementation(()=>paused);
  vi.spyOn(v,'readyState','get').mockReturnValue(4);
  const play=vi.spyOn(v,'play').mockImplementation(async()=>{paused=false});
  vi.spyOn(v,'pause').mockImplementation(()=>{});
  let hidden=false;
  vi.spyOn(document,'hidden','get').mockImplementation(()=>hidden);
  startVideoHelper();
  const cmd=register.mock.calls.at(-1)![1];
  await cmd({action:'start'});
  const hide=()=>{hidden=true;document.dispatchEvent(new Event('visibilitychange'))};
  if (mode==='hidden'||mode==='gate'||mode==='stop'||mode==='ended') hide();
  if(mode==='gate') document.body.insertAdjacentHTML('beforeend','<div role="dialog">人脸识别</div>');
  if(mode==='ended') vi.spyOn(v,'ended','get').mockReturnValue(true);
  paused=true;
  v.dispatchEvent(new Event('pause'));
  if(mode==='blur-first')hide();
  if(mode==='stop')await cmd({action:'stop'});
  await vi.advanceTimersByTimeAsync(800);
  if(mode==='manual-before-switch')hide();
  await vi.advanceTimersByTimeAsync(1000);
  expect(play).toHaveBeenCalledTimes(['hidden','blur-first'].includes(mode)?2:1);
});
