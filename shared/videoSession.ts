import type { MessageMap, VideoCmd, VideoState } from './types/messages';

type Progress = { time?:number; since:number; retries:number };
type Frame = { instance?: string; finished: boolean; ready: boolean; failure?: string; progress?:Progress };
type Options = { active: boolean; rate: number; muted: boolean; autoNext: boolean; mixed: boolean; completedCount: number };
export type VideoSnapshot = Options & {
  frames: [number, Frame][]; current: number|null; course: string; retired?:string[];
  skips?:number; lastKey?:string;
};
type Transport = {
  command: (id:number,cmd:VideoCmd)=>Promise<MessageMap['VIDEO_CMD']['res']>;
  probe?: (id:number)=>Promise<MessageMap['VIDEO_PROBE']['res']>;
  navigate: ()=>Promise<MessageMap['CHAPTER_NEXT']['res']>;
  status: ()=>Promise<MessageMap['CHAPTER_STATUS']['res']>;
  hasQuiz?: ()=>Promise<boolean>;
  emit: (state:VideoState)=>void;
  save: (data:VideoSnapshot)=>void;
};

// Each tab owns one coordinator. Only its selected player can advance the course.
export class VideoSession {
  private frames = new Map<number,Frame>();
  private current: number|null = null;
  private revision = 0;
  private retired = new Set<string>();
  private stopping?: Promise<unknown>;
  private starting?: Frame;
  private checking?: symbol;
  private timer?: ReturnType<typeof setTimeout>;
  private jumping = false;
  private skips = 0;
  private since = 0;
  private lastKey = '';
  state: VideoState|null = null;
  get playerIds() { return this.current===null ? [...this.frames.keys()] : [this.current]; }
  get active() { return this.opts.active; }

  constructor(readonly course:string, private opts:Options, private io:Transport, saved?:VideoSnapshot) {
    if (saved && saved.course === course) {
      this.frames = new Map(saved.frames);
      this.current = saved.current;
      const {frames,current,course:_,retired,skips,lastKey,...config} = saved;
      this.retired=new Set(retired);
      this.skips=skips ?? 0;
      this.lastKey=lastKey ?? '';
      this.opts = config;
      if (this.current!==null && !this.frames.has(this.current)) this.current=null;
    }
    if (this.active && this.current===null) this.wait();
  }

  private save() {
    this.io.save({...this.opts,course:this.course,frames:[...this.frames],current:this.current,
      retired:[...this.retired],skips:this.skips,lastKey:this.lastKey});
  }

  private show(message:string, extra:Partial<VideoState>={}) {
    this.state = {
      hasVideo:[...this.frames.values()].some(f=>f.ready), playing:false, paused:true,
      ended:false,currentTime:0,duration:0,rate:this.opts.rate,muted:this.opts.muted,
      ...extra,active:this.active,completedCount:this.opts.completedCount,
      videoCountOnPage:this.frames.size,message,
    };
    this.io.emit(this.state);
  }

  private clearWait() {
    clearTimeout(this.timer);
    this.timer=undefined;
    this.since=0;
  }

  dispose() {
    this.revision++;
    this.checking=undefined;
    this.starting=undefined;
    this.clearWait();
    this.opts.active=false;
    this.jumping=false;
  }

  private finish(message:string,warning?:string) {
    this.dispose();
    this.current=null;
    this.save();
    this.show(message,{ended:true,warning});
  }

  private retire(instance?:string) {
    if (!instance) return;
    this.retired.add(instance);
    if (this.retired.size>128) this.retired.delete(this.retired.values().next().value!);
  }

  async hello(id:number,data:MessageMap['VIDEO_HELLO']['req']) {
    if (data.instance && this.retired.has(data.instance)) return;
    const revision=this.revision;
    const old=this.frames.get(id);
    const same=old && data.instance===old.instance;
    if (!same) this.retire(old?.instance);
    const frame=same ? old : {instance:data.instance,finished:false,ready:false};
    frame.finished ||= !!data.alreadyFinished;
    frame.ready=!!data.hasVideo;
    if (this.current===id && (!same || !frame.ready || frame.finished)) this.current=null;
    this.frames.set(id,frame);
    this.save();
    // Removed cross-origin frames don't always get to deliver pagehide.
    const previous=this.current;
    if (this.active && previous!==null && previous!==id && this.io.probe) {
      const oldFrame=this.frames.get(previous);
      const live=await this.io.probe(previous).catch(()=>null);
      if (revision!==this.revision || this.frames.get(id)!==frame) return;
      if (this.current===previous && this.frames.get(previous)===oldFrame &&
          (!live?.attached || live.instance!==oldFrame?.instance)) {
        this.retire(oldFrame?.instance);
        this.frames.delete(previous);
        this.current=null;
        this.save();
      }
    }
    if (!this.active) {
      this.show(data.alreadyFinished?'当前任务点已完成':'检测到课程视频');
    } else if (this.current===null && !this.jumping) {
      await this.startReady();
    }
  }

  gone(id:number,instance:string) {
    this.retire(instance);
    if (this.frames.get(id)?.instance!==instance) return;
    this.frames.delete(id);
    if (this.current===id) this.current=null;
    this.save();
    if (this.active && this.current===null && !this.jumping) void this.startReady();
  }

  update(id:number,state:VideoState & {instance?:string}) {
    if (!this.frames.has(id) || (this.active && id!==this.current)) return;
    if (state.instance && state.instance!==this.frames.get(id)?.instance) return;
    if (!this.active && state.active) return;
    if (state.warning) return this.finish(state.warning,state.warning);
    if (this.active && state.playing) this.resetSkips();
    if (this.active || !this.state || state.playing)
      this.show(state.message ?? (state.playing?'正在播放':'视频已暂停'),state);
  }

  async command(cmd:VideoCmd,autoNext=true) {
    if (cmd.action==='stop') {
      this.finish('视频连播已停止');
      const stopping=Promise.all([this.stopping,...[...this.frames.keys()].map(id=>this.io.command(id,cmd).catch(()=>{}))]);
      this.stopping=stopping;
      await stopping;
      if (this.stopping===stopping) this.stopping=undefined;
    } else if (cmd.action==='start') {
      if (this.active && (this.current!==null || this.jumping)) {
        const changed=this.opts.mixed!==!!cmd.mixed;
        this.opts.mixed=!!cmd.mixed;
        this.opts.autoNext=!!cmd.mixed || autoNext;
        if (cmd.rate!==undefined) this.opts.rate=cmd.rate;
        if (cmd.muted!==undefined) this.opts.muted=cmd.muted;
        this.save();
        if (this.current!==null) {
          if (changed)
            await this.io.command(this.current,{action:'setMixed',mixed:this.opts.mixed}).catch(()=>{});
          if (this.state && !this.state.playing && !this.starting) {
            const reply=await this.io.command(this.current,{
              action:'start',rate:this.opts.rate,muted:this.opts.muted,mixed:this.opts.mixed,
            }).catch(()=>null);
            if (reply?.playing) this.show('正在连播',{...this.state,playing:true,paused:false,ended:false});
            else if (reply?.waitingQuiz) this.show(this.opts.mixed?'正在处理视频弹题':'视频弹题待处理，请使用联动或手动提交');
          }
        }
        return;
      }
      this.revision++;
      for (const frame of this.frames.values()) {
        delete frame.failure;
        delete frame.progress;
      }
      this.clearWait();
      this.resetSkips();
      this.jumping=false;
      Object.assign(this.opts,{active:true,mixed:!!cmd.mixed,autoNext:!!cmd.mixed || autoNext,
        rate:cmd.rate ?? this.opts.rate,muted:cmd.muted ?? this.opts.muted});
      this.save();
      await this.startReady();
    } else {
      if (cmd.action==='setRate') this.opts.rate=cmd.rate;
      else if (cmd.action==='setMute') this.opts.muted=cmd.muted;
      else this.opts.mixed=cmd.mixed;
      this.save();
      await Promise.all([...this.frames.keys()].map(id=>this.io.command(id,cmd).catch(()=>{})));
    }
  }

  private resetSkips() {
    if (!this.skips && !this.lastKey) return;
    this.skips=0;
    this.lastKey='';
    this.save();
  }

  // Queries may overlap each other, an explicit start, or a chapter change.
  public async watchdog() {
    if (!this.active || this.jumping || this.stopping || this.checking) return;
    const id=this.current;
    if (id===null) return this.wait();
    const frame=this.frames.get(id);
    if (!frame || this.starting===frame || !this.io.probe) return;
    const token=this.checking=Symbol();
    const revision=this.revision;
    const current=()=>this.active && !this.jumping && revision===this.revision &&
      this.current===id && this.frames.get(id)===frame;
    try {
      const before=this.state;
      const [live,status]=await Promise.all([
        this.io.probe(id).catch(()=>null),this.io.status().catch(()=>null),
      ]);
      if (!current()) return;
      if (status?.kind==='verification' || (live?.instance===frame.instance && live?.blocked)) {
        this.finish('请先完成验证','检测到验证，已暂停连播');
        if (live?.attached && !live.blocked && live.instance===frame.instance)
          await this.io.command(id,{action:'stop'}).catch(()=>{});
        return;
      }
      if (this.state!==before && this.state?.playing) return;
      if (!live?.attached || live.instance!==frame.instance) {
        this.retire(frame.instance);
        this.frames.delete(id);
        this.current=null;
        this.save();
        return await this.startReady();
      }
      if (live.quiz) return;
      if (live.ended) return await this.ended(id,live.instance);
      if (live.playing===undefined) return; // older content scripts only report attachment

      const time=Number.isFinite(live.currentTime) ? live.currentTime : undefined;
      const now=Date.now();
      const state={...this.state,playing:live.playing,paused:!live.playing,ended:false,
        currentTime:time ?? this.state?.currentTime ?? 0};
      if (live.manualPaused || live.ready!==true) {
        if (live.manualPaused && frame.progress) {
          delete frame.progress;
          this.save();
        }
        this.show(live.manualPaused?'视频已手动暂停':'等待播放器就绪…',state);
        return;
      }
      const previous=frame.progress;
      if (!previous || previous.time!==time) {
        frame.progress={time,since:now,retries:0};
        if (previous?.retries) this.save();
      }
      const progress=frame.progress!;
      // Never infer completion from elapsed time. A play() acknowledgement
      // alone does not prove that playback actually advanced.
      if (live.playing && (time===undefined || now-progress.since<30000)) {
        this.resetSkips();
        this.show('正在连播',state);
        return;
      }
      if (progress.retries && now-progress.since<15000) {
        this.show('等待播放恢复…',state);
        return;
      }
      if (progress.retries>=2) return this.finish('播放进度持续停滞，请检查播放器后重新启动');
      progress.retries++;
      progress.since=now;
      this.save();
      this.show('尝试恢复播放…',state);
      const cmd={action:'start' as const,rate:this.opts.rate,muted:this.opts.muted,mixed:this.opts.mixed,resumeInstance:live.instance};
      const reply=await this.io.command(id,cmd).catch(()=>null);
      if (!current()) return;
      if (reply?.reason?.includes('验证')) return this.finish(reply.reason,reply.reason);
      if (reply?.playing) this.show('正在连播',{...this.state,playing:true,paused:false,ended:false});
      else this.show(reply?.reason || '未确认恢复播放，等待再次检查',{...this.state,playing:false,paused:true});
    } finally {
      if (this.checking===token) this.checking=undefined;
    }
  }

  private async startReady(afterEnd=false) {
    const revision=this.revision;
    if (this.stopping) await this.stopping;
    if (revision!==this.revision || !this.active || this.current!==null || this.jumping) return;
    for (const [id,frame] of this.frames) {
      if (!frame.ready || frame.finished || frame.failure) continue;
      this.checking=undefined;
      this.current=id;
      this.clearWait();
      this.save();
      this.show('正在启动播放器…');
      this.starting=frame;
      const reply=await this.io.command(id,{action:'start',rate:this.opts.rate,muted:this.opts.muted,mixed:this.opts.mixed}).catch(()=>null);
      if (revision!==this.revision || this.current!==id || this.frames.get(id)!==frame) return;
      this.starting=undefined;
      if (!reply) {
        this.frames.delete(id);
        this.current=null;
        this.save();
        continue;
      }
      if (reply.waitingQuiz) {
        this.show(this.opts.mixed?'正在处理视频弹题':'视频弹题待处理，请使用联动或手动提交');
        return;
      }
      if (reply.replacing) {
        this.current=null;
        this.save();
        this.wait();
        return;
      }
      if (!reply.playing) {
        this.current=null;
        frame.failure=reply.reason || '未确认视频播放，请手动点击播放';
        if (frame.failure.includes('验证')) return this.finish(frame.failure,frame.failure);
        this.save();
        continue;
      } else {
        this.resetSkips();
        this.show('正在连播',{...this.state,playing:true,paused:false,ended:false});
      }
      return;
    }
    const failure=[...this.frames.values()].find(f=>!f.finished && f.failure)?.failure;
    if (failure && ![...this.frames.values()].some(f=>!f.ready && !f.finished)) return this.finish(failure);
    if (afterEnd && this.frames.size && [...this.frames.values()].every(f=>f.finished)) {
      if (this.opts.mixed && this.io.hasQuiz) {
        const quizReady=await this.io.hasQuiz().catch(()=>false);
        if (revision!==this.revision || !this.active || this.current!==null || this.jumping) return;
        if (quizReady) {
          this.show('本节视频已完成，准备进入同页测验…',{yieldQuiz:true});
          return;
        }
      }
      await this.next();
    } else this.wait();
  }

  // Wait for lazy players, and give sibling iframes time to register before skipping
  // a completed task. Unknown pages time out instead of silently skipping a video.
  private wait() {
    if (this.timer || !this.active || this.current!==null || this.jumping) return;
    if (!this.since) {
      this.since=Date.now();
      this.show('等待任务点及播放器加载…');
    }
    const revision=this.revision;
    this.timer=setTimeout(async()=>{
      this.timer=undefined;
      const status=await this.io.status().catch(()=>null);
      if (!this.active || this.current!==null || this.jumping || revision!==this.revision) return;
      if (status?.kind==='verification') return this.finish('请先完成验证','检测到验证，已暂停连播');
      if ([...this.frames.values()].some(f=>f.ready && !f.finished && !f.failure)) return this.startReady();
      const completed=this.frames.size>0 && [...this.frames.values()].every(f=>f.finished);
      if (this.opts.mixed && this.io.hasQuiz && (completed || !this.frames.size)) {
        const quizReady=await this.io.hasQuiz().catch(()=>false);
        if (!this.active || this.current!==null || this.jumping || revision!==this.revision) return;
        if (quizReady) {
          this.show('检测到章节测验，交由联动处理…',{yieldQuiz:true});
          return;
        }
      }
      const nonVideo=(status?.kind==='document' && ![...this.frames.values()].some(f=>f.ready && !f.finished)) ||
        (!this.frames.size && status?.kind==='quiz' && !this.opts.mixed);
      if (completed || nonVideo) {
        if (!this.opts.autoNext) return this.finish('当前任务无待播视频，自动切节已关闭');
        if (++this.skips>15 || (status?.key && this.lastKey===status.key))
          return this.finish('未找到新的待播任务，已停止以避免循环');
        this.lastKey=status?.key ?? '';
        await this.next();
        return;
      }
      if (this.opts.mixed && !this.frames.size && status?.kind==='quiz') {
        this.show('检测到章节测验，交由联动处理…',{yieldQuiz:true});
        return;
      }
      if (Date.now()-this.since>=30000) return this.finish('等待播放器超时，请检查任务类型或重新开始连播');
      this.wait();
    },1800);
  }

  async ended(id:number,instance:string) {
    const frame=this.frames.get(id);
    if (!this.active || this.current!==id || !frame || frame.finished || frame.instance!==instance) return;
    frame.finished=true;
    this.opts.completedCount++;
    this.current=null;
    this.save();
    if (!this.opts.autoNext) return this.finish('本视频播放完成，自动切节已关闭');
    await this.startReady(true);
  }

  async next() {
    if (this.jumping) return {ok:false,message:'正在切换章节，请稍候'};
    const revision=++this.revision;
    this.jumping=true;
    this.clearWait();
    const previous=this.current;
    this.current=null;
    const previousFrames=this.frames;
    for (const frame of previousFrames.values()) this.retire(frame.instance);
    this.frames=new Map();
    this.save();
    if (previous!==null) await this.io.command(previous,{action:'stop'}).catch(()=>{});
    if (revision!==this.revision) return {ok:false,message:'已停止'};
    this.show('正在切换任务点…');
    const result=await this.io.navigate().catch(()=>null);
    if (revision!==this.revision) return {ok:false,message:'已停止'};
    this.jumping=false;
    if (!result) {
      // A full-page chapter change closes the reply port before the new iframe reports.
      if (this.active) await this.startReady();
      return {ok:false,message:'切节消息中断，等待页面重新加载'};
    }
    if (!result.ok && result.message.includes('验证')) {
      this.finish(result.message,result.message);
      return result;
    }
    if (!result.ok && ![...this.frames.values()].some(f=>f.ready && !f.finished)) {
      if (!this.frames.size) {
        this.frames=previousFrames;
        for (const frame of previousFrames.values()) if (frame.instance) this.retired.delete(frame.instance);
      }
      this.finish(result.message);
    } else if (this.active) await this.startReady();
    return result;
  }
}
