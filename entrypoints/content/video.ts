import { createInlineQuiz } from './inlineQuiz';
import { onMessage, sendToBackground } from '../../shared/messaging';
import type { VideoState } from '../../shared/types/messages';
import { clampVideoRate, detectVerificationGate } from '../../shared/videoUtils';

export function isVideoFrame(): boolean {
  return (
    /(?:\/ananas\/modules\/(?:video|fastvideo)|\/multimedia\/)/i.test(location.href) ||
    !!document.querySelector('video#video_html5_api, .video-js video')
  );
}

function findVideo(): HTMLVideoElement | null {
  return (
    document.querySelector<HTMLVideoElement>('video#video_html5_api') ??
    document.querySelector<HTMLVideoElement>('.video-js video') ??
    document.querySelector<HTMLVideoElement>('video')
  );
}

function isFrameJobFinished(): boolean {
  try {
    const fe = window.frameElement as HTMLElement | null;
    if (
      fe?.closest?.('.ans-attach-ct, .ans-job')?.classList.contains('ans-job-finished') ||
      fe?.closest?.('.ans-job-finished')
    ) {
      return true;
    }
  } catch {
    /* 跨域 frameElement 不可访问时忽略 */
  }
  return false;
}

/**
 * 课程视频播放器助手（运行在视频 iframe 或视频页）。
 * 严格使用标准 HTML5 <video> API（play/pause/playbackRate/muted）控制播放，
 * 不伪造任何后端上报请求，遇人机/人脸验证立即暂停并提示。
 */
export function startVideoHelper(): void {
  let active = false;
  let instance = crypto.randomUUID();
  let generation = 0;
  let away = false;
  let listeners = new AbortController();
  let targetRate = 1.5;
  let targetMuted = true;
  let endedSent = false;
  let manualPaused = false;
  let boundVideo: HTMLVideoElement | null = null;
  let lastPushAt = 0;
  let pending: number | undefined;
  let errorTimer: number | undefined;
  let attempts = 0;
  let errorRecoveries = 0;
  let lastHidden = -Infinity;
  let lastBlur = -Infinity;
  let lastInteraction = -Infinity;
  const cancelResume = () => {
    window.clearTimeout(pending);
    pending = undefined;
    window.clearTimeout(errorTimer);
    errorTimer = undefined;
  };
  const isVisibleErrorModal = () => {
    const errEl = document.querySelector<HTMLElement>('.vjs-error-display:not(.vjs-hidden)');
    if (!errEl) return false;
    const style = getComputedStyle(errEl);
    return style.display !== 'none' && style.visibility !== 'hidden';
  };
  const interaction = (e: Event) => {
    if (e.isTrusted) {
      lastInteraction = Date.now();
      if (active && boundVideo?.paused) manualPaused=true;
      cancelResume();
    }
  };
  document.addEventListener('pointerdown', interaction, true);
  document.addEventListener('keydown', interaction, true);
  window.addEventListener('blur', () => {
    lastBlur = Date.now();
    attempts = 0;
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      lastHidden = Date.now();
      attempts = 0;
    }
  }, true);

  const buildState = (v: HTMLVideoElement | null, extra?: Partial<VideoState>): VideoState => {
    const duration = v && Number.isFinite(v.duration) ? v.duration : 0;
    const currentTime = v && Number.isFinite(v.currentTime) ? v.currentTime : 0;
    return {
      active,
      hasVideo: Boolean(v),
      playing: Boolean(v && !v.paused && !v.ended && v.readyState >= 2),
      paused: Boolean(!v || v.paused),
      ended: Boolean(v?.ended),
      currentTime,
      duration,
      rate: v ? v.playbackRate : targetRate,
      muted: v ? v.muted : targetMuted,
      completedCount: 0,
      videoCountOnPage: 1,
      ...extra,
    };
  };

  const pushState = (extra?: Partial<VideoState>) => {
    if (away) return;
    const state = {...buildState(boundVideo, extra),instance};
    void sendToBackground('VIDEO_STATE', state).catch(() => {});
  };

  const tryPlay = async (v: HTMLVideoElement, current: () => boolean) => {
    if (detectVerificationGate(document)) {
      active = false;
      v.pause();
      pushState({
        message: '检测到人机验证/验证码，已暂停等待处理',
        warning: '检测到人机验证/人脸识别，已暂停，请手动完成',
      });
      return '需要人工验证，已暂停';
    }

    endedSent = false;
    v.muted = targetMuted;
    v.playbackRate = clampVideoRate(targetRate);

    try {
      await v.play();
      if (!current()) return;
      pushState({ message: `正在播放（${v.playbackRate}×）`, warning: undefined });
    } catch (error) {
      if (!current() || (error as Error)?.name === 'AbortError' || detectVerificationGate(document)) return;
      // Edge 媒体自动播放策略或 Video.js 需点击播放控件：先静音并尝试点击播放按钮再触发 play()
      v.muted = true;
      targetMuted = true;
      const playCtrl =
        document.querySelector<HTMLElement>('.vjs-big-play-button') ??
        document.querySelector<HTMLElement>('.vjs-play-control.vjs-paused');
      if (playCtrl && !playCtrl.hidden && getComputedStyle(playCtrl).display !== 'none') {
        playCtrl.click();
        await new Promise((resolve) => setTimeout(resolve, 150));
        if (!current()) return;
        if (!v.paused && !v.ended) {
          pushState({ message: `已静音播放（${v.playbackRate}×）`, warning: undefined });
          return;
        }
      }
      if (!current()) return;
      try {
        await v.play();
        if (!current()) return;
        pushState({ message: `已静音播放（${v.playbackRate}×）`, warning: undefined });
      } catch (err) {
        if (!current() || (err as Error)?.name==='AbortError') return;
        if ((err as Error)?.name === 'NotAllowedError') {
          return '浏览器拦截了自动播放（Edge 请在「设置 → Cookie 和网站权限 → 媒体自动播放」中将学习通设为允许）';
        }
        return '视频未能启动，请检查播放器或手动播放一次';
      }
    }
  };

  const scheduleErrorRecovery = (v: HTMLVideoElement) => {
    if (!active || away || errorTimer !== undefined || errorRecoveries >= 3 || detectVerificationGate(document)) return;
    const request = generation;
    errorTimer = window.setTimeout(async () => {
      errorTimer = undefined;
      if (!active || away || request !== generation || v !== boundVideo || !v.isConnected) return;
      if (detectVerificationGate(document)) {
        active = false;
        pushState({ warning: '需要人工验证，已暂停' });
        return;
      }
      const stillBroken = Boolean(v.error) || isVisibleErrorModal();
      if (!stillBroken) return;
      errorRecoveries++;
      manualPaused = false;
      const radios = Array.from(
        document.querySelectorAll<HTMLInputElement>('.ans-vjserrdisplay-opt input[type=radio]'),
      );
      const alt = radios.find((r) => !r.disabled && !r.checked) ?? radios.find((r) => !r.disabled);
      if (alt) {
        const lineName = alt.parentElement?.textContent?.trim() || '备用线路';
        pushState({ message: `视频网络错误，自动切换${lineName}（第 ${errorRecoveries} 次）…` });
        alt.click();
        await new Promise((resolve) => setTimeout(resolve, 2000));
        const cur = boundVideo;
        if (!active || away || request !== generation || !cur?.isConnected || detectVerificationGate(document)) return;
        if (cur.paused && !cur.ended && !cur.error) {
          const reason = await tryPlay(cur, () => active && request === generation && cur === boundVideo);
          if (reason && request === generation) pushState({ message: reason });
        }
        return;
      }
      if (v.error) {
        const resumeAt = Number.isFinite(v.currentTime) ? v.currentTime : 0;
        pushState({ message: `视频网络错误，尝试重新加载（第 ${errorRecoveries} 次）…` });
        try {
          v.load();
          if (resumeAt > 0) v.currentTime = resumeAt;
        } catch {
          /* 部分播放器封装不支持直接 load/seek */
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
        if (!active || away || request !== generation || v !== boundVideo || !v.isConnected) return;
        const reason = await tryPlay(v, () => active && request === generation && v === boundVideo);
        if (reason && request === generation) pushState({ message: reason });
      }
    }, 800);
  };

  const inline = createInlineQuiz(()=>boundVideo,message=>pushState({message}),async v=>{
    if (!active || away || v!==boundVideo || !v.isConnected || detectVerificationGate(document)) return;
    manualPaused=false;
    const request=generation;
    const reason=await tryPlay(v,()=>active && generation===request && v===boundVideo);
    if (reason && request===generation) pushState({message:reason});
  });

  const bindVideoElement = (v: HTMLVideoElement) => {
    if (boundVideo === v) return;
    listeners.abort();
    listeners = new AbortController();
    boundVideo = v;
    manualPaused=false;
    const listen = (type: string, fn: () => void) =>
      v.addEventListener(type,()=>{if (!away && v.isConnected && v===boundVideo) fn();},{signal:listeners.signal});
    endedSent = false;

    listen('loadedmetadata', () => {
      if (active) {
        v.muted = targetMuted;
        v.playbackRate = clampVideoRate(targetRate);
      }
      pushState();
    });

    listen('play', () => {
      if (v.paused || v.ended) return;
      inline.playing();
      manualPaused=false;
      errorRecoveries=0;
      cancelResume();
      if (active) {
        v.playbackRate = clampVideoRate(targetRate);
        v.muted = targetMuted;
      }
      pushState({ message: active ? `正在连播（${v.playbackRate}×）` : '视频播放中' });
    });

    listen('error', () => {
      if (!active || away) return;
      manualPaused = false;
      pushState({ message: '检测到视频网络错误，准备自动切换线路…' });
      scheduleErrorRecovery(v);
    });

    listen('pause', () => {
      if (v.ended || !v.paused) return;
      const hasError = Boolean(v.error) || isVisibleErrorModal();
      const interacted=Date.now()-lastInteraction<600;
      const unfocused=typeof document.hasFocus==='function' && !document.hasFocus();
      const bgLike=document.hidden || unfocused;
      if (active && !hasError && (interacted || !bgLike)) manualPaused=true;
      pushState({ message: hasError ? '检测到视频网络错误，准备自动切换线路…' : active ? '视频已暂停' : '已暂停' });
      if (hasError) {
        scheduleErrorRecovery(v);
        return;
      }
      if (!active || interacted || pending !== undefined) return;
      inline.scan();
      // A site may pause on blur just before visibilitychange or when user switches windows.
      const pausedAt = Date.now();
      pending = window.setTimeout(async () => {
        pending = undefined;
        const lostFocusAt = Math.max(lastHidden, lastBlur);
        const nowUnfocused = typeof document.hasFocus === 'function' && !document.hasFocus();
        const bgAfterHide = document.hidden && pausedAt >= lastHidden;
        if (!active || !v.isConnected || v !== boundVideo || !v.paused || v.ended ||
            v.error || v.seeking || endedSent || inline.blocked() ||
            (!document.hidden && !nowUnfocused && lostFocusAt < pausedAt) ||
            (!bgAfterHide && pausedAt - lostFocusAt > 5000) ||
            lostFocusAt - pausedAt > 500) return;
        manualPaused=false;
        if (detectVerificationGate(document)) {
          active = false;
          pushState({warning:'需要人工验证，已暂停'});
          return;
        }
        if (attempts++ >= 2) {
          pushState({message:'后台播放反复暂停，请回到页面检查播放器'});
          return;
        }
        const request=generation;
        try {
          await v.play();
        } catch {
          if (active && request===generation && v===boundVideo) pushState({ message:'浏览器未允许后台播放，请回到页面继续' });
        }
      }, 350);
    });

    listen('ratechange', () => {
      pushState();
    });

    listen('volumechange', () => {
      pushState();
    });

    listen('timeupdate', () => {
      if (active && detectVerificationGate(document)) {
        active = false;
        v.pause();
        pushState({
          message: '检测到人机验证/人脸识别，已暂停',
          warning: '检测到人机验证/人脸识别，已暂停，请手动完成',
        });
        return;
      }
      const now = Date.now();
      if (now - lastPushAt >= 800) {
        lastPushAt = now;
        pushState();
      }
    });

    listen('ended', () => {
      if (!active || endedSent || !v.ended || inline.blocked()) return;
      if (detectVerificationGate(document)) {
        active=false;
        pushState({warning:'需要人工验证，已暂停'});
        return;
      }
      endedSent = true;
      active = false;
      const request=++generation;
      pushState({ ended: true, message: '本视频播放完毕，准备切换下一任务…' });
      const event = {instance};
      void sendToBackground('VIDEO_ENDED',event).catch(async () => {
        await new Promise(resolve=>setTimeout(resolve,500));
        if (!away && request===generation && event.instance===instance && endedSent)
          await sendToBackground('VIDEO_ENDED',event).catch(()=>{});
      });
    });
  };

  // Video.js can replace its element long after the iframe loaded.
  function announce() {
    void sendToBackground('VIDEO_HELLO', {
      alreadyFinished: isFrameJobFinished(), hasVideo: Boolean(boundVideo), instance,
    }).catch(()=>{});
  }
  function refresh() {
    if (away) return;
    const next = findVideo();
    if (next === boundVideo) return;
    cancelResume();
    inline.cancel();
    listeners.abort();
    active = false;
    generation++;
    instance = crypto.randomUUID();
    boundVideo = null;
    if (next) bindVideoElement(next);
    announce();
  }
  onMessage('VIDEO_PROBE',()=>{
    const v=boundVideo;
    if (away || !v?.isConnected) return {instance,attached:false};
    const blocked=detectVerificationGate(document);
    if (blocked && active) {
      inline.cancel();
      active=false;
      generation++;
      cancelResume();
      v.pause();
      pushState({warning:'需要人工验证，已暂停'});
    }
    const {playing,ended,currentTime,duration}=buildState(v);
    const jobDone = isFrameJobFinished();
    const hasError = Boolean(v.error) || isVisibleErrorModal();
    if (active && hasError) scheduleErrorRecovery(v);
    const effectivelyEnded = ended || (active && jobDone && v.paused && duration > 0 && currentTime >= duration - 1);
    if (active && v.paused && !effectivelyEnded && !hasError) inline.scan();
    return {instance,attached:true,playing,ended:effectivelyEnded,finished:jobDone,currentTime,blocked,quiz:inline.blocked(),
      ready:v.readyState>=2 && !v.seeking && !v.error && !hasError && pending===undefined && errorTimer===undefined,
      manualPaused:manualPaused && v.paused && !effectivelyEnded && !hasError};
  });
  onMessage('VIDEO_INLINE',async action=>{
    const present=inline.present();
    if (action==='cancel') inline.cancel();
    if (action==='fill' && present) return {present,filled:await inline.answer(false)};
    return {present};
  });
  onMessage('VIDEO_CMD', async (cmd) => {
    const v = findVideo();
    if (boundVideo !== v) {
      refresh();
      if (cmd.action==='start' && (!v || 'resumeInstance' in cmd)) {
        return {ok:true,playing:false,replacing:!v,reason:'播放器正在替换'};
      }
    }

    switch (cmd.action) {
      case 'setMixed': {
        if (active) inline.enable(cmd.mixed);
        return {ok:true};
      }
      case 'start': {
        if (away) return {ok:true,playing:false,reason:'播放器已离场'};
        // A recovery command can arrive after a user pause, end or DOM replacement.
        if ('resumeInstance' in cmd) {
          if (cmd.resumeInstance!==instance || inline.blocked() || !v || v.ended || endedSent || v.seeking ||
              v.error || v.readyState<2 || pending!==undefined || (manualPaused && v.paused))
            return {ok:true,playing:false,reason:'播放器状态已变化，等待重新检查'};
        }
        manualPaused=false;
        cancelResume();
        attempts = 0;
        errorRecoveries = 0;
        active = true;
        if (typeof cmd.rate === 'number') targetRate = clampVideoRate(cmd.rate);
        if (typeof cmd.muted === 'boolean') targetMuted = cmd.muted;
        if (!v) {
          active=false;
          pushState({ message: '未找到 <video> 播放器（等待加载）' });
          return { ok:true, playing:false, reason:'播放器仍在加载' };
        }
        // A missing source or an interrupted play() must not count as a started player.
        const request = ++generation;
        inline.enable(!!cmd.mixed);
        if (inline.blocked()) return {ok:true,playing:false,waitingQuiz:true};
        const deadline = Date.now()+12000;
        const hasSource = () => !!(v.currentSrc || v.getAttribute('src')?.trim() || v.srcObject ||
          v.querySelector('source[src]:not([src=""])') || v.readyState);
        const current = () => active && !manualPaused && request===generation && v.isConnected && v===boundVideo;
        if (!hasSource() && current()) {
          const bigBtn = document.querySelector<HTMLElement>('.vjs-big-play-button');
          if (bigBtn && !bigBtn.hidden && getComputedStyle(bigBtn).display !== 'none') {
            bigBtn.click();
          }
        }
        while (!hasSource() && Date.now()<deadline && current()) {
          await new Promise(resolve=>setTimeout(resolve,200));
        }
        if (current() && !hasSource()) {
          active=false;
          return {ok:true,playing:false,reason:'等待视频源超时，请检查播放器后重试'};
        }
        let reason: string | undefined;
        for (let attempt=0;attempt<2;attempt++) {
          if (!current()) break;
          let timer: number | undefined;
          let expired=false;
          try {
            reason=await Promise.race([tryPlay(v,()=>!expired && current()),new Promise<undefined>(resolve=>{
              timer=window.setTimeout(resolve,8000);
            })]);
          } finally { expired=true; window.clearTimeout(timer); }
          if (active && request===generation && inline.blocked()) return {ok:true,playing:false,waitingQuiz:true};
          if (!current()) break;
          // 真实网络流下 play() 已成功但首帧仍在缓冲（readyState < 2），给缓冲留出窗口避免误判停播
          if (!v.paused && !v.ended && v.readyState < 2) {
            const bufDeadline = Date.now() + 3500;
            while (current() && !v.paused && !v.ended && v.readyState < 2 && Date.now() < bufDeadline) {
              await new Promise(resolve => setTimeout(resolve, 150));
            }
          }
          if (active && request===generation && inline.blocked()) return {ok:true,playing:false,waitingQuiz:true};
          if (!current()) break;
          if (!v.paused && !v.ended && v.readyState >= 2) return {ok:true,playing:true};
          if (!attempt) await new Promise(resolve=>setTimeout(resolve,500));
        }
        if (request===generation && active && !manualPaused) {
          active=false;
          v.pause();
        }
        return {ok:true,playing:false,reason:reason ?? '视频未能启动，请检查播放器或手动播放一次'};
      }
      case 'stop': {
        inline.cancel();
        generation++;
        cancelResume();
        active = false;
        manualPaused = true;
        v?.pause();
        pushState({ message: '视频连播已停止' });
        return { ok: true };
      }
      case 'setRate': {
        targetRate = clampVideoRate(cmd.rate);
        if (v) v.playbackRate = targetRate;
        pushState({ message: `倍速已调整为 ${targetRate}×` });
        return { ok: true };
      }
      case 'setMute': {
        targetMuted = cmd.muted;
        if (v) v.muted = targetMuted;
        pushState();
        return { ok: true };
      }
    }
  });
  const initial = findVideo();
  if (initial) bindVideoElement(initial);
  announce();
  const observer = new MutationObserver(()=>{
    if (!boundVideo?.isConnected) refresh();
    if (active && boundVideo?.paused) inline.scan();
  });
  observer.observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['class','hidden','aria-hidden','style']});
  window.addEventListener('pagehide',()=>{
    away=true;
    inline.cancel();
    generation++;
    if (active) boundVideo?.pause();
    active=false;
    cancelResume();
    void sendToBackground('VIDEO_GONE',{instance}).catch(()=>{});
  });
  window.addEventListener('pageshow',e=>{
    if (!e.persisted) return;
    away=false;
    if (findVideo()!==boundVideo) refresh();
    else {
      instance=crypto.randomUUID();
      announce();
    }
  });
}
