import {beforeEach, expect, it, vi} from 'vitest';
import background from '../entrypoints/background';

const mock = vi.hoisted(() => ({
  handlers: new Map<string, (payload:unknown,sender:unknown)=>Promise<any>>(),
  remove: vi.fn(), frame:vi.fn(), solve:vi.fn(), config:vi.fn(),
  requestKeepAwake: vi.fn(), releaseKeepAwake: vi.fn(),
  tabUpdate: vi.fn(async()=>({})), tabGet: vi.fn(),
  alarmCreate: vi.fn(), alarmClear: vi.fn(async()=>true),
  alarmListener: vi.fn(),
  store:new Map<string,unknown>(),
}));
vi.mock('#imports',()=>({
  defineBackground:(fn:unknown)=>fn,
  storage:{defineItem:()=>({
    getValue:async()=>mock.store.get('run'),
    setValue:async(data:unknown)=>mock.store.set('run',structuredClone(data)),
  })},
  browser:{
    power:{requestKeepAwake:mock.requestKeepAwake,releaseKeepAwake:mock.releaseKeepAwake},
    alarms:{create:mock.alarmCreate,clear:mock.alarmClear,onAlarm:{addListener:mock.alarmListener}},
    tabs:{onRemoved:{addListener:mock.remove},sendMessage:async()=>{},update:mock.tabUpdate,get:mock.tabGet},
    runtime:{onMessage:{addListener:vi.fn()},onStartup:{addListener:vi.fn()},getURL:(path:string)=>'chrome-extension://demo'+path},
    storage:{local:{
      set:async(data:Record<string,unknown>)=>Object.entries(data).forEach(([k,v])=>mock.store.set(k,structuredClone(v))),
      get:async(k:string)=>({[k]:mock.store.get(k)}),
    },session:{
      set:async(data:Record<string,unknown>)=>Object.entries(data).forEach(([k,v])=>mock.store.set(k,structuredClone(v))),
      remove:async(keys:string[])=>keys.forEach(k=>mock.store.delete(k)),
      get:async(k:string|null)=>k===null ? Object.fromEntries(mock.store.entries()) : ({[k]:mock.store.get(k)}),
    }},
  },
}));
vi.mock('../shared/messaging',()=>({
  onMessage:(type:string,fn:any)=>mock.handlers.set(type,fn),
  createRouter:()=>vi.fn(),sendToFrame:mock.frame,
}));
vi.mock('../shared/storage',()=>({getSettings:mock.config}));
vi.mock('../shared/ai/client',()=>({solveQuestion:mock.solve}));
const boot = background as unknown as ()=>void;
const config={enabled:true,concurrency:2,minGapMs:0,maxGapMs:0,maxPerMinute:120,videoAutoStart:false,videoAutoNext:true};
const send=(type:string,payload?:unknown,id=1,frameId=0,course=7)=>mock.handlers.get(type)!(payload,{
  tab:{id,url:'https://mooc1.chaoxing.com/mycourse/studentstudy?courseId='+course},frameId,
});
const state=async(id=1)=>(await send('QUERY_STATE',undefined,id)).state;
async function start(id=1) {
  await send('RUN_CMD','start',id);
  return mock.frame.mock.calls.at(-1)![3].runId as string;
}
const parse=(runId:string,totalInPaper=1,paperIndex=0)=>send('QUESTION_PARSED',{
  runId,question:{id:'q'+paperIndex,type:'single'},totalInPaper,paperIndex,
});
beforeEach(()=>{
  vi.resetAllMocks();
  mock.store.clear();
  mock.config.mockResolvedValue(config);
  mock.frame.mockResolvedValue({ok:true});
  mock.solve.mockResolvedValue({answer:{selections:['A']}});
  boot();
});
it('隔离不同标签页的运行状态、停止与子页面报到，关闭原标签页释放任务',async()=>{
  await start();
  await send('RUN_CMD','stop',2);
  await send('WORK_HELLO',{mode:'legacy'},1,42);
  expect(mock.frame).toHaveBeenCalledTimes(1);
  expect(await state(2)).toBeNull();
  expect((await state()).active).toBe(true);
  await expect(start(2)).rejects.toThrow('另一个标签页');
  mock.remove.mock.calls.forEach(([fn])=>fn(1));
  expect(await start(2)).toBeTruthy();
  expect((await state(2)).phase).toBe('collect');
});
it('停止后立即重启，旧的异步结果和消息不能推进新一轮',async()=>{
  let release!:(v:unknown)=>void;
  mock.solve.mockImplementationOnce(()=>new Promise(r=>release=r));
  const first=await start();
  await parse(first);
  await vi.waitFor(()=>expect(mock.solve).toHaveBeenCalledOnce());
  await send('RUN_CMD','stop');
  const second=await start();
  expect(first).not.toBe(second);
  await parse(first);
  expect((await state()).phase).toBe('collect');
  await parse(second);
  await vi.waitFor(async()=>expect((await state()).phase).toBe('fill'));
  release({answer:{selections:['B']}});
  await new Promise(r=>setTimeout(r,10));
  const data={qid:'q0',paperIndex:0};
  await send('FILL_RESULT',{...data,runId:first,kind:'filled'});
  expect((await send('FILL_REQUEST',{...data,runId:first})).answer).toBeNull();
  expect((await send('FILL_REQUEST',{...data,runId:second})).answer.selections).toEqual(['A']);
  await send('FILL_RESULT',{...data,runId:second,kind:'filled'});
  expect(await state()).toMatchObject({done:1,phase:'done'});
  expect((await send('FILL_REQUEST',{...data,runId:second})).answer).toBeNull();
});
it('缺失答题卡或回填时题序改变会明确终止',async()=>{
  await parse(await start(),0);
  expect((await state()).phase).toBe('error');
  const runId=await start();
  await parse(runId);
  await vi.waitFor(async()=>expect((await state()).phase).toBe('fill'));
  await send('FILL_RESULT',{runId,qid:'other',paperIndex:0,kind:'empty'});
  expect((await state()).phase).toBe('error');
});
it('后台重启后找回子页面，未加载及无响应时不虚报成功',async()=>{
  await expect(send('CMD_START')).rejects.toThrow('未检测到');
  await send('WORK_HELLO',{mode:'structured-whole'},1,42);
  boot();
  await send('CMD_START');
  expect(mock.frame).toHaveBeenCalledWith(1,42,'CMD_START',undefined);
  expect((await send('CHAPTER',{action:'probe'})).frame).toBe(42);
  mock.frame.mockRejectedValueOnce(Error('未响应'));
  await expect(send('CMD_RETRY')).rejects.toThrow('未响应');
  mock.remove.mock.calls.forEach(([fn])=>fn(1));
  await expect(send('CMD_START')).rejects.toThrow('未检测到');
});
it('读取设置期间停止，不会延迟自动开播',async()=>{
  await send('QUERY_VIDEO_STATE');
  let release!:(v:unknown)=>void;
  mock.config.mockImplementationOnce(()=>new Promise(r=>release=r));
  const starting=send('VIDEO_CMD',{action:'start'});
  await vi.waitFor(()=>expect(release).toBeDefined());
  await send('VIDEO_CMD',{action:'stop'});
  release(config);
  await starting;
  expect((await send('QUERY_VIDEO_STATE')).state?.active).toBe(false);
});
it('课程变化或关闭标签页使尚未加载的旧视频会话失效',async()=>{
  let release!:(v:unknown)=>void;
  mock.config.mockImplementationOnce(()=>new Promise(r=>release=r));
  const old=send('QUERY_VIDEO_STATE');
  await send('VIDEO_CMD',{action:'stop'},1,0,8);
  release(config);
  await expect(old).rejects.toThrow('页面已切换');
  expect(mock.store.get('video-session-1')).toMatchObject({course:'8',active:false});
});

it('两份可答测验并存时禁止自动选择，后续操作不会改投新页面',async()=>{
  await send('WORK_HELLO',{mode:'structured-whole'},1,12);
  await send('WORK_HELLO',{mode:'structured-whole'},1,18);
  mock.frame.mockResolvedValue({status:'ready',title:'测验'});
  expect((await send('CHAPTER',{action:'probe'})).status).toBe('end');
  await expect(send('CHAPTER',{action:'submit'})).rejects.toThrow('未绑定');
  await send('CHAPTER',{action:'cancel',frame:12});
  expect(mock.frame.mock.calls.at(-1)![1]).toBe(12);
});

it('新开页面启用自动连播，即使首项是文档也会继续定位后续视频',async()=>{
  vi.useFakeTimers();
  try {
    mock.config.mockResolvedValue({...config,videoAutoStart:true});
    mock.frame.mockImplementation(async(_id,_frame,type)=>type==='CHAPTER_STATUS'
      ? {kind:'document',key:'chapter-1'} : {ok:true});
    await send('QUERY_VIDEO_STATE');
    await vi.advanceTimersByTimeAsync(2000);
    expect(mock.frame).toHaveBeenCalledWith(1,0,'CHAPTER_NEXT',undefined);
    await send('VIDEO_CMD',{action:'stop'});
  } finally {vi.useRealTimers();}
});

it('播放器弹题优先于普通作业子页面，单独答题只路由填入',async()=>{
  await send('WORK_HELLO',{mode:'legacy'},1,19);
  await send('VIDEO_HELLO',{instance:'current',hasVideo:true},1,24);
  mock.frame.mockImplementation(async(_tab,_frame,type,action)=>type==='VIDEO_INLINE'
    ? {present:true,filled:action==='fill'} : {ok:true});
  expect((await send('CMD_SINGLE')).ok).toBe(true);
  expect(mock.frame.mock.calls.at(-1)).toEqual([1,24,'VIDEO_INLINE','fill']);
  expect(mock.frame.mock.calls.some(([,fid])=>fid===19)).toBe(false);
});

it('视频弹题事件写入本地日志，只有设置页可查，清空保留设置',async()=>{
  const viewer=(action:string)=>mock.handlers.get('DIAGNOSTICS')!(action,{url:'chrome-extension://demo/options.html'});
  mock.store.set('settings',{enabled:true});
  await send('ENGINE_STATE',{active:true,phase:'solve',message:'视频弹题 · 正在作答'},1,24);
  await expect(send('DIAGNOSTICS','list')).rejects.toThrow('设置页');
  expect((await viewer('list')).entries.at(-1).event).toBe('视频弹题');
  expect((await viewer('clear')).entries).toEqual([]);
  expect(mock.store.get('settings')).toEqual({enabled:true});
});

it('同一课程同一标签页仅允许一次恢复，答题、停止、过期和换课均失效',async()=>{
  const save=()=>send('MIXED_FLOW',{action:'running',seen:['a12','https://invalid.example/']});
  const restore=(id=1,course=7)=>send('MIXED_FLOW',{action:'restore'},id,0,course);
  await save();
  boot();
  expect(await restore(2)).toEqual({});
  expect(await restore()).toEqual({seen:['a12']});
  expect(await restore()).toEqual({});
  for (const action of ['quiz','stop']) {
    await save();
    await send('MIXED_FLOW',{action});
    expect(await restore()).toEqual({});
  }
  await save();
  expect(await restore(1,8)).toEqual({});
  vi.useFakeTimers();
  try {
    await save();
    vi.advanceTimersByTime(121000);
    expect(await restore()).toEqual({});
  } finally { vi.useRealTimers(); }
});

it('CHAPTER probe 在非答题外壳帧抢占首位时仍选中唯一就绪或已完成的测验子页面',async()=>{
  await send('WORK_HELLO',{mode:'structured-whole',hasQuestions:true},1,12);
  await send('WORK_HELLO',{mode:'legacy'},1,25);
  mock.frame.mockImplementation(async(_tab,fid)=>{
    if (fid===25) return {status:'wait',message:'等待'};
    if (fid===12) return {status:'ready',title:'测验一',message:'就绪'};
    return null;
  });
  expect(await send('CHAPTER',{action:'probe',round:1,token:'p1'})).toMatchObject({status:'ready',frame:12,title:'测验一'});

  mock.frame.mockImplementation(async(_tab,fid)=>{
    if (fid===25) return {status:'wait',message:'等待'};
    if (fid===12) return {status:'complete',alreadyDone:true,message:'已完成'};
    return null;
  });
  expect(await send('CHAPTER',{action:'probe',round:1,token:'p2'})).toMatchObject({status:'complete',alreadyDone:true,frame:12});
});

it('联动与视频连播期间自动开启系统防息屏，进入测验保持，停止或关闭标签页后立即释放',async()=>{
  mock.config.mockResolvedValue({...config,videoKeepAwake:true});
  await send('MIXED_FLOW',{action:'running',seen:[]},1,0,7);
  await vi.waitFor(()=>expect(mock.requestKeepAwake).toHaveBeenCalledWith('display'));
  await send('MIXED_FLOW',{action:'quiz'},1,0,7);
  expect(mock.releaseKeepAwake).not.toHaveBeenCalled();
  await send('MIXED_FLOW',{action:'stop',reason:'手动停止'},1,0,7);
  await vi.waitFor(()=>expect(mock.releaseKeepAwake).toHaveBeenCalledTimes(1));

  // 关闭正在联动的标签页也要立刻释放
  await send('MIXED_FLOW',{action:'running',seen:[]},2,0,7);
  await vi.waitFor(()=>expect(mock.requestKeepAwake).toHaveBeenCalledTimes(2));
  mock.remove.mock.calls.forEach(([fn])=>fn(2));
  await vi.waitFor(()=>expect(mock.releaseKeepAwake).toHaveBeenCalledTimes(2));
});

it('Edge 防睡眠标签页守卫与原生 alarms 巡检：SW 重启后仍能唤醒并探测活跃播放器',async()=>{
  mock.config.mockResolvedValue({...config,videoKeepAwake:true});
  mock.frame.mockResolvedValue({ok:true,playing:true});
  await send('VIDEO_HELLO',{instance:'inst-1',hasVideo:true},1,15,7);
  await send('VIDEO_CMD',{action:'start',mixed:true},1,0,7);
  await vi.waitFor(()=>expect(mock.tabUpdate).toHaveBeenCalledWith(1,{autoDiscardable:false}));
  expect(mock.alarmCreate).toHaveBeenCalledWith('zhida-watchdog',{periodInMinutes:0.5});

  // 模拟 SW 重启（重新 boot 清空内存 videoSessions，但 session storage 仍有持久化记录）
  boot();
  mock.tabGet.mockResolvedValue({id:1,url:'https://mooc1.chaoxing.com/mycourse/studentstudy?courseId=7'});
  mock.frame.mockImplementation(async(_tab,_fid,type)=>
    type==='VIDEO_PROBE' ? {instance:'inst-1',attached:true,playing:true,ready:true,currentTime:88}
      : {kind:'unknown',key:'k1'});
  const onAlarm=mock.alarmListener.mock.calls.at(-1)![0] as (a:{name:string})=>void;
  onAlarm({name:'zhida-watchdog'});
  await vi.waitFor(()=>expect(mock.frame).toHaveBeenCalledWith(1,15,'VIDEO_PROBE',undefined));

  await send('VIDEO_CMD',{action:'stop'},1,0,7);
  await vi.waitFor(()=>expect(mock.alarmClear).toHaveBeenCalledWith('zhida-watchdog'));
  await vi.waitFor(()=>expect(mock.tabUpdate).toHaveBeenCalledWith(1,{autoDiscardable:true}));
});
