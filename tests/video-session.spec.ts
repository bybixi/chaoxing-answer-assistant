import { describe,it,expect,vi,afterEach } from 'vitest';
import { VideoSession, type VideoSnapshot } from '../shared/videoSession';
import type { MessageMap, VideoCmd } from '../shared/types/messages';

type Probe=MessageMap['VIDEO_PROBE']['res'];

function setup(saved?:VideoSnapshot) {
  vi.useFakeTimers();
  const command=vi.fn(async (_id:number,_cmd:VideoCmd)=>({ok:true as const,playing:true}));
  const navigate=vi.fn(async()=>({ok:true,message:'已切换'}));
  const status=vi.fn(async(): Promise<{kind:'quiz'|'verification'|'unknown';key:string}>=>({kind:'unknown',key:'a'}));
  const save=vi.fn<(s:VideoSnapshot)=>void>();
  const probe=vi.fn(async(id:number):Promise<Probe>=>({instance:String(id),attached:true}));
  const session=new VideoSession('course',{active:false,autoNext:true,mixed:false,muted:true,rate:1.5,completedCount:0},
    {command,navigate,status,save,probe,emit:vi.fn()},saved);
  const add=(id:number,ready=true,done=false,instance=String(id))=>session.hello(id,{instance,hasVideo:ready,alreadyFinished:done});
  const start=()=>session.command({action:'start'});
  return {session,command,navigate,status,add,start,save,probe};
}
afterEach(()=>vi.useRealTimers());
describe('连播巡检',()=>{
  const live={instance:'1',attached:true,ready:true,playing:true,currentTime:42};
  const paused={...live,playing:false,manualPaused:false};
  const poll=(session:VideoSession)=>session.watchdog();
  async function restored() {
    const first=setup();
    await first.add(1);await first.start();
    const saved=structuredClone(first.save.mock.calls.at(-1)![0]);
    first.session.dispose();
    return setup(saved);
  }
  it('SW 重启后从正在播放的帧恢复进度，不重复启动',async()=>{
    const {session,probe,command}=await restored();
    probe.mockResolvedValue(live);
    await poll(session);
    expect(session.state).toMatchObject({playing:true,currentTime:42,active:true});
    expect(command).not.toHaveBeenCalled();
  });
  it('SW 恢复后补偿漏报的结束事件，并发查询和迟到 ended 只推进一次',async()=>{
    const {session,probe,navigate}=await restored();
    probe.mockResolvedValue({...paused,ended:true});
    await Promise.all([poll(session),poll(session)]);
    expect(navigate).toHaveBeenCalledTimes(1);
    await session.ended(1,'1');
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(session.state?.completedCount).toBe(1);
  });
  it('补报结束时优先播放同页兄弟帧，关闭自动切节时保持停止',async()=>{
    const {session,add,start,command,probe,navigate}=setup();
    await add(1);await add(2);await start();
    probe.mockResolvedValueOnce({...paused,ended:true});
    await poll(session);
    expect(command.mock.calls.map(c=>c[0])).toEqual([1,2]);
    await session.command({action:'start'},false);
    probe.mockResolvedValueOnce({...paused,instance:'2',ended:true});
    await poll(session);
    expect(session.active).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });
  it.each(['removed','detached','replaced'])('当前帧丢失 %s 时不把旧视频算作完成',async mode=>{
    const {session,command,probe,add,navigate}=await restored();
    await add(2);
    if (mode==='removed') probe.mockRejectedValueOnce(Error('no receiver'));
    else probe.mockResolvedValueOnce({...live,attached:mode!=='detached',instance:mode==='replaced'?'other':'1',ended:true});
    await poll(session);await add(1);await session.ended(1,'1');
    expect(command.mock.calls.map(c=>c[0])).toEqual([2]);
    expect(session.state?.completedCount).toBe(0);
    expect(navigate).not.toHaveBeenCalled();
  });
  it('手动暂停、未就绪和旧版探测不触发播放，验证优先于结束',async()=>{
    const {session,command,navigate,probe}=await restored();
    probe.mockResolvedValueOnce({...paused,manualPaused:true});
    await poll(session);
    expect(session.state).toMatchObject({playing:false,paused:true,currentTime:42});
    probe.mockResolvedValueOnce({...paused,ready:false});
    await poll(session);await poll(session);
    expect(session.active).toBe(true);
    probe.mockResolvedValueOnce({...paused,blocked:true,ended:true});
    await poll(session);
    expect(session.state?.warning).toContain('验证');
    expect(session.active).toBe(false);
    expect(command).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });
  it('顶层验证期间不恢复意外停播',async()=>{
    const {session,probe,status,command}=await restored();
    probe.mockResolvedValue(paused);
    status.mockResolvedValue({kind:'verification',key:'a'});
    await poll(session);
    expect(session.state?.warning).toContain('验证');
    expect(command.mock.calls.filter(c=>c[1].action==='start')).toHaveLength(0);
  });
  it('意外暂停去重并限制同一进度的重试次数，不跳过视频',async()=>{
    const {session,probe,command,navigate}=await restored();
    probe.mockResolvedValue(paused);
    await Promise.all([poll(session),poll(session)]);
    expect(command).toHaveBeenCalledTimes(1);
    expect(command.mock.calls[0][1]).toMatchObject({action:'start',rate:1.5,muted:true});
    await poll(session);
    expect(command).toHaveBeenCalledTimes(1);
    for (let i=0;i<4;i++) {
      await vi.advanceTimersByTimeAsync(30000);
      await poll(session);
    }
    expect(command).toHaveBeenCalledTimes(2);
    expect(session.active).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });
  it('播放标志为真但时间长期不动才尝试恢复，进度变化重新计时',async()=>{
    const {session,probe,command}=await restored();
    probe.mockResolvedValue(live);
    await poll(session);
    await vi.advanceTimersByTimeAsync(25000);
    probe.mockResolvedValue({...live,currentTime:50});
    await poll(session);
    await vi.advanceTimersByTimeAsync(10000);await poll(session);
    expect(command).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25000);await poll(session);
    expect(command).toHaveBeenCalledTimes(1);
  });
  it('探测期间停止重启，迟到的结束回执无效',async()=>{
    const {session,probe,command,start,navigate}=await restored();
    let resolve!:(p:Probe)=>void;
    probe.mockImplementationOnce(()=>new Promise(r=>resolve=r));
    const pending=poll(session);
    await session.command({action:'stop'});await poll(session);await start();
    expect(probe).toHaveBeenCalledTimes(1);
    resolve({...paused,ended:true});await pending;
    expect(command.mock.calls.map(c=>c[1].action)).toEqual(['stop','start']);
    expect(navigate).not.toHaveBeenCalled();
  });
  it('短暂缓冲和 SW 恢复不重置同一停滞位置的重试上限',async()=>{
    const first=await restored();
    first.probe.mockResolvedValue(paused);
    await poll(first.session);
    const saved=structuredClone(first.save.mock.calls.at(-1)![0]);
    first.session.dispose();
    const {session,probe,command}=setup(saved);
    probe.mockResolvedValue(paused);
    await poll(session);
    expect(command).not.toHaveBeenCalled();
    for (let i=0;i<2;i++) {
      probe.mockResolvedValueOnce({...paused,ready:false});
      await poll(session);
      await vi.advanceTimersByTimeAsync(30000);await poll(session);
    }
    expect(command).toHaveBeenCalledTimes(1);
    expect(session.active).toBe(false);
  });
  it('旧探测未返回时，新章节可独立巡检，切节中不探测',async()=>{
    const {session,add,probe,navigate}=await restored();
    let resolve!:(p:Probe)=>void;
    probe.mockImplementationOnce(()=>new Promise(r=>resolve=r));
    const pending=poll(session);
    navigate.mockImplementationOnce(async()=>{
      await add(2);await poll(session);
      return {ok:true,message:'已切换'};
    });
    await session.next();
    probe.mockResolvedValue({...live,instance:'2',currentTime:7});
    await poll(session);
    resolve({...paused,ended:true});await pending;
    expect(probe.mock.calls.map(c=>c[0])).toEqual([1,2]);
    expect(session.state).toMatchObject({currentTime:7,completedCount:0});
    expect(navigate).toHaveBeenCalledTimes(1);
  });
  it('等待启动回执时不重发，切节失败后巡检不重复点击',async()=>{
    const {session,add,probe,command,navigate,start}=setup();
    await add(1);
    command.mockImplementationOnce(async()=>{
      await poll(session);
      return {ok:true,playing:true};
    });
    await start();
    expect(probe).not.toHaveBeenCalled();
    navigate.mockResolvedValue({ok:false,message:'点击后章节未变化'});
    probe.mockResolvedValue({...paused,ended:true});
    await poll(session);await poll(session);
    await vi.advanceTimersByTimeAsync(30000);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(session.active).toBe(false);
  });
  it('连续切节丢回执后 SW 重启仍识别相同任务，不再次点击',async()=>{
    const first=setup();
    first.navigate.mockRejectedValueOnce(Error('port closed'));
    await first.start();await first.add(1,true,true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(first.navigate).toHaveBeenCalledTimes(1);
    const saved=structuredClone(first.save.mock.calls.at(-1)![0]);
    first.session.dispose();
    const {session,add,navigate}=setup(saved);
    await add(2,true,true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(navigate).not.toHaveBeenCalled();
    expect(session.active).toBe(false);
  });
});
describe('连播状态机',()=>{
  it('停止未回执前不发送重启，旧启动失败回执不打断重启',async()=>{
    const {session,command,add,start}=setup();
    await add(1);
    type Reply={ok:true;playing:boolean};
    let fail!: (reply:Reply)=>void;
    let stopped!: (reply:Reply)=>void;
    command.mockImplementationOnce(()=>new Promise(r=>fail=r))
      .mockImplementationOnce(()=>new Promise(r=>stopped=r));
    const first=start();
    const stop=session.command({action:'stop'});
    const restart=start();
    expect(command).toHaveBeenCalledTimes(2);
    stopped({ok:true,playing:false});
    await Promise.all([stop,restart]);
    fail({ok:true,playing:false});await first;
    expect(command.mock.calls.map(c=>c[1].action)).toEqual(['start','stop','start']);
    expect(session.state?.playing).toBe(true);
  });
  it('切节回执前旧帧再次报到和重复启动均不抢占新帧',async()=>{
    const {session,command,navigate,add,start}=setup();
    await add(1);await start();
    let callsDuringJump=0;
    navigate.mockImplementationOnce(async()=>{
      await add(1);await add(2);await start();
      callsDuringJump=command.mock.calls.length;
      return {ok:true,message:'ok'};
    });
    await session.ended(1,'1');
    expect(callsDuringJump).toBe(1);
    expect(command.mock.calls.map(c=>c[0])).toEqual([1,2]);
  });
  it('切节后 SW 恢复仍忽略旧帧报到',async()=>{
    const original=setup();
    await original.add(1);await original.start();await original.session.ended(1,'1');
    const saved=original.save.mock.calls.at(-1)![0];
    original.session.dispose();
    const {add,command}=setup(saved);
    await add(1);await add(2);
    expect(command.mock.calls.map(c=>c[0])).toEqual([2]);
  });
  it('首帧失败仍等待懒加载兄弟帧，不循环重试失败帧',async()=>{
    const {command,add,start}=setup();
    await add(1);await add(2,false);
    command.mockResolvedValueOnce({ok:true,playing:false});
    await start();await vi.advanceTimersByTimeAsync(4000);await add(2);
    expect(command.mock.calls.map(c=>c[0])).toEqual([1,2]);
  });
  it('替换、离场和切节后迟到的 hello 与旧状态均无效',async()=>{
    const {session,command,add,start}=setup();
    await add(1);await start();await add(1,true,false,'new');
    await add(1);
    session.update(1,{...session.state!,instance:'1',warning:'旧验证'});
    expect(session.state?.playing).toBe(true);
    await session.ended(1,'new');
    await add(1,true,false,'new');
    await add(2);
    session.gone(2,'2');await add(2);await add(3);
    expect(command.mock.calls.map(c=>c[0])).toEqual([1,1,2,3]);
  });
  it('探测回执跨越停止和重启，不能删除重启后的当前帧',async()=>{
    const {session,command,add,start,probe}=setup();
    await add(1);await start();
    let resolve!: (value:{instance:string;attached:boolean})=>void;
    probe.mockImplementationOnce(()=>new Promise(r=>resolve=r));
    const pending=add(2);
    await session.command({action:'stop'});await start();
    resolve({instance:'1',attached:false});await pending;
    expect(command.mock.calls.filter(c=>c[1].action==='start').map(c=>c[0])).toEqual([1,1]);
  });
  it('当前帧离场时立即接管已就绪的兄弟帧',async()=>{
    const {session,command,add,start}=setup();
    await add(1);await add(2);await start();
    session.gone(1,'1');
    expect(command.mock.calls.map(c=>c[0])).toEqual([1,2]);
  });
  it('启动失败时播放其他可用帧，保留失败任务供手动重试',async()=>{
    const {session,command,add,start,navigate}=setup();
    await add(1);await add(2);
    command.mockResolvedValueOnce({ok:true,playing:false});
    await start();await session.ended(2,'2');
    expect(navigate).not.toHaveBeenCalled();
    expect(session.active).toBe(false);
    await start();
    expect(command.mock.calls.map(c=>c[0])).toEqual([1,2,1]);
  });
  it('跨章整页刷新导致回执通道断开，新播放器仍接管',async()=>{
    const {session,command,navigate,add,start}=setup();
    await add(1);await start();
    navigate.mockRejectedValueOnce(new Error('port closed'));
    await session.ended(1,'1');
    await add(8);
    expect(session.state?.playing).toBe(true);
    expect(command.mock.calls.map(c=>c[0])).toEqual([1,8]);
  });
  it('旧帧丢失卸载通知时探测并切换到新帧',async()=>{
    const {session,command,probe,add,start}=setup();
    await add(1);await start();
    probe.mockRejectedValueOnce(new Error('removed'));
    await add(2);
    expect(command.mock.calls.map(c=>c[0])).toEqual([1,2]);
    expect(session.state?.playing).toBe(true);
  });
  it('收到验证提示时，早到的新播放器也不启动',async()=>{
    const {session,command,navigate,add,start}=setup();
    await add(1);await start();
    navigate.mockImplementationOnce(async()=>{await add(2);return {ok:false,message:'切节需要验证'}});
    await session.ended(1,'1');
    expect(command).toHaveBeenCalledTimes(1);
    expect(session.state?.warning).toContain('验证');
  });
  it('多视频依次接管，重复结束和旧页面事件不推进',async()=>{
    const {session,command,navigate,add,start}=setup();
    await add(1);await add(2);await start();
    await session.ended(2,'2');
    await Promise.all([session.ended(1,'1'),session.ended(1,'1')]);
    expect(command.mock.calls.map(c=>c[0])).toEqual([1,2]);
    expect(navigate).not.toHaveBeenCalled();
    await session.ended(2,'2');
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(session.state?.completedCount).toBe(2);
  });
  it('下一节先报到，后收到切节回执，启动恰好一次',async()=>{
    const {session,command,navigate,add,start}=setup();
    await add(3);await start();
    navigate.mockImplementationOnce(async()=>{await add(4);return {ok:true,message:'ok'}});
    await session.ended(3,'3');
    await add(4);
    expect(command.mock.calls.map(c=>c[0])).toEqual([3,4]);
    expect(session.state?.playing).toBe(true);
  });
  it('慢加载 iframe 不抢占已就绪的播放器',async()=>{
    const {session,command,add,start}=setup();
    await start();await add(1,false);
    expect(command).not.toHaveBeenCalled();
    await add(2);await add(1);
    await session.ended(2,'2');
    expect(command.mock.calls.map(c=>c[0])).toEqual([2,1]);
  });
  it('没有播放器时等待，完成页迟到的兄弟帧仍可播放',async()=>{
    const {command,navigate,add,start}=setup();
    await start();await add(1,true,true);
    await vi.advanceTimersByTimeAsync(1000);
    await add(2);
    await vi.advanceTimersByTimeAsync(3000);
    expect(navigate).not.toHaveBeenCalled();
    expect(command).toHaveBeenCalledTimes(1);
  });
  it('全完成任务自动向后找，收到新帧后开始',async()=>{
    const {command,navigate,add,start}=setup();
    await start();await add(1,true,true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(navigate).toHaveBeenCalledTimes(1);
    await add(2);
    expect(command.mock.calls[0][0]).toBe(2);
  });
  it('播放器替换时旧实例的 pagehide 和 ended 不影响新实例',async()=>{
    const {session,command,navigate,add,start}=setup();
    await add(1);await start();await add(1,true,false,'replacement');
    session.gone(1,'1');
    await session.ended(1,'1');
    expect(navigate).not.toHaveBeenCalled();
    expect(command).toHaveBeenCalledTimes(2);
    await session.ended(1,'replacement');
    expect(navigate).toHaveBeenCalledTimes(1);
  });
  it('切节中点停止，下一帧不启动',async()=>{
    const {session,command,navigate,add,start}=setup();
    await add(1);await start();
    navigate.mockImplementationOnce(async()=>{await session.command({action:'stop'});await add(2);return {ok:true,message:'ok'}});
    await session.ended(1,'1');
    expect(session.active).toBe(false);
    expect(command).toHaveBeenCalledTimes(1);
  });
  it('未实际开播不报成功，允许重新启动',async()=>{
    const {session,command,add,start}=setup();
    command.mockResolvedValueOnce({ok:true,playing:false});
    await add(1);await start();
    expect(session.state?.active).toBe(false);
    await start();
    expect(session.state?.playing).toBe(true);
  });
  it('SW 重启后根据会话恢复当前播放器与连播意愿',async()=>{
    const {save,add,start}=setup();
    await add(1);await start();
    const {session,navigate}=setup(save.mock.calls.at(-1)![0]);
    await session.ended(1,'1');
    expect(navigate).toHaveBeenCalledTimes(1);
  });
  it('自动切节关闭时停在当前视频',async()=>{
    const {session,add,navigate}=setup();
    await add(1);await session.command({action:'start'},false);await session.ended(1,'1');
    expect(navigate).not.toHaveBeenCalled();
    expect(session.active).toBe(false);
  });
  it('纯连播跳过测验，联动模式保留测验',async()=>{
    const {session,status,navigate,start}=setup();
    status.mockResolvedValue({kind:'quiz',key:'q'});
    await start();await vi.advanceTimersByTimeAsync(2000);
    expect(navigate).toHaveBeenCalledTimes(1);
    await session.command({action:'start',mixed:true});
    await vi.advanceTimersByTimeAsync(2000);
    expect(navigate).toHaveBeenCalledTimes(1);
  });
  it('未知任务超时提示，验证拦截，不盲跳',async()=>{
    const {session,status,navigate,start}=setup();
    await start();await vi.advanceTimersByTimeAsync(33000);
    expect(session.state?.message).toContain('超时');
    status.mockResolvedValue({kind:'verification',key:'q'});
    await start();await vi.advanceTimersByTimeAsync(2000);
    expect(session.state?.warning).toContain('验证');
    expect(navigate).not.toHaveBeenCalled();
  });
});
