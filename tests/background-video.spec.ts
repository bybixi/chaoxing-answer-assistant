// @vitest-environment happy-dom
import {it,expect,vi,afterEach} from 'vitest';
import {startVideoHelper} from '../entrypoints/content/video';
const register=vi.hoisted(()=>vi.fn());
vi.mock('../shared/messaging',()=>({onMessage:register,sendToBackground:async()=>({ok:true})}));
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers();document.body.innerHTML=''});
it.each(['hidden','visible','stop','gate','ended','manual-before-switch','blur-first'])('video pause %s',async mode=>{
  vi.useFakeTimers();
  document.body.innerHTML='<video></video>';
  const v=document.querySelector('video')!;
  const play=vi.spyOn(v,'play').mockResolvedValue();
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
  v.dispatchEvent(new Event('pause'));
  if(mode==='blur-first')hide();
  if(mode==='stop')await cmd({action:'stop'});
  await vi.advanceTimersByTimeAsync(800);
  if(mode==='manual-before-switch')hide();
  await vi.advanceTimersByTimeAsync(1000);
  expect(play).toHaveBeenCalledTimes(['hidden','blur-first'].includes(mode)?2:1);
});
