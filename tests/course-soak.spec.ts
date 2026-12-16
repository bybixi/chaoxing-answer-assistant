import {expect,it,vi} from 'vitest';
import { VideoSession, type VideoSnapshot } from '../shared/videoSession';
import type {VideoCmd} from '../shared/types/messages';

it('8 小时虚拟课表，48 节、定期重启、漏发 ended、重复回执和延迟挂载',async()=>{
  vi.useFakeTimers();
  try {
    const played:number[]=[];
    let index=1, ended=false, saved:VideoSnapshot|undefined;
    const opts=()=>({active:false,rate:1.5,muted:true,autoNext:true,mixed:false,completedCount:0});
    const io={
      command:async(id:number,cmd:VideoCmd)=>{
        if(cmd.action==='start') played.push(id);
        return {ok:true as const,playing:true};
      },
      navigate:async()=>{
        if(index===48) return {ok:false,message:'已到课程结尾'};
        index++;
        return {ok:true,message:'已切换'};
      },
      probe:async(id:number)=>({instance:'v'+id,attached:id===index,playing:!ended,ready:true,ended,currentTime:ended?600:300}),
      status:async()=>({kind:'unknown' as const,key:String(index)}),
      emit:()=>{},
      save:(data:VideoSnapshot)=>{saved=structuredClone(data);},
    };
    let run=new VideoSession('local',opts(),io);
    await run.command({action:'start'});
    for(let id=1;id<=48;id++){
      expect(index).toBe(id);
      ended=false;
      await vi.advanceTimersByTimeAsync(id%3===0?7200:700);
      const instance='v'+id;
      await run.hello(id,{instance,hasVideo:true});
      await vi.advanceTimersByTimeAsync(600000);
      if(id%5===0){
        run.dispose();
        run=new VideoSession('local',opts(),io,saved);
      }
      ended=true;
      if(id%4) await run.ended(id,instance);
      else await run.watchdog?.();
      expect(saved?.completedCount).toBe(id);
      await run.ended(id,instance);
    }
    expect(played).toEqual(Array.from({length:48},(_,i)=>i+1));
    expect(run.active).toBe(false);
    run.dispose();
  } finally {vi.useRealTimers();}
});
