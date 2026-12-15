import { onMessage, sendToBackground } from '../../shared/messaging';
import type { VideoState } from '../../shared/types/messages';
import { clampVideoRate, detectVerificationGate } from '../../shared/videoUtils';

export function isVideoFrame(): boolean {
  return (
    /(?:\/ananas\/modules\/video|\/multimedia\/)/i.test(location.href) ||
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
    if (fe?.closest?.('.ans-attach-ct')?.classList.contains('ans-job-finished')) {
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
  let targetRate = 1.5;
  let targetMuted = true;
  let endedSent = false;
  let boundVideo: HTMLVideoElement | null = null;
  let lastPushAt = 0;
  let pending: number | undefined;
  let attempts = 0;
  let lastHidden = -Infinity;
  let lastInteraction = -Infinity;
  const cancelResume = () => {
    window.clearTimeout(pending);
    pending = undefined;
  };
  const interaction = (e: Event) => {
    if (e.isTrusted) {
      lastInteraction = Date.now();
      cancelResume();
    }
  };
  document.addEventListener('pointerdown', interaction, true);
  document.addEventListener('keydown', interaction, true);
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
      playing: Boolean(v && !v.paused && !v.ended),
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
    void sendToBackground('VIDEO_STATE', buildState(boundVideo, extra)).catch(() => {});
  };

  const tryPlay = async (v: HTMLVideoElement) => {
    if (detectVerificationGate(document)) {
      active = false;
      v.pause();
      pushState({
        message: '检测到人机验证/验证码，已暂停等待处理',
        warning: '检测到人机验证/人脸识别，已暂停，请手动完成',
      });
      return;
    }

    endedSent = false;
    v.muted = targetMuted;
    v.playbackRate = clampVideoRate(targetRate);

    try {
      await v.play();
      pushState({ message: `正在播放（${v.playbackRate}×）`, warning: undefined });
    } catch (error) {
      if (!active || v !== boundVideo || (error as Error).name === 'AbortError') return;
      // 某些页面需要点击 Video.js 大播放按钮或先静音再触发 play()
      v.muted = true;
      targetMuted = true;
      const bigBtn = document.querySelector<HTMLElement>('.vjs-big-play-button');
      if (bigBtn) bigBtn.click();
      try {
        await v.play();
        pushState({ message: `已静音播放（${v.playbackRate}×）`, warning: undefined });
      } catch (err) {
        active = false;
        pushState({
          message: `浏览器拦截自动播放，请先手动点击一次视频播放（${(err as Error).message}）`,
        });
      }
    }
  };

  const bindVideoElement = (v: HTMLVideoElement) => {
    if (boundVideo === v) return;
    boundVideo = v;
    endedSent = false;

    v.addEventListener('loadedmetadata', () => {
      if (active) {
        v.muted = targetMuted;
        v.playbackRate = clampVideoRate(targetRate);
      }
      pushState();
    });

    v.addEventListener('play', () => {
      cancelResume();
      if (active) {
        v.playbackRate = clampVideoRate(targetRate);
        v.muted = targetMuted;
      }
      pushState({ message: active ? `正在连播（${v.playbackRate}×）` : '视频播放中' });
    });

    v.addEventListener('pause', () => {
      if (v.ended || !v.paused) return;
      pushState({ message: active ? '视频已暂停' : '已暂停' });
      if (!active || Date.now() - lastInteraction < 600 || pending !== undefined) return;
      // A site may pause on blur just before visibilitychange. Recheck after both events.
      const pausedAt = Date.now();
      pending = window.setTimeout(async () => {
        pending = undefined;
        if (!active || !v.isConnected || v !== boundVideo || !v.paused || v.ended ||
            v.error || v.seeking || endedSent || (!document.hidden && lastHidden < pausedAt) ||
            pausedAt - lastHidden > 5000 || lastHidden - pausedAt > 500) return;
        if (detectVerificationGate(document)) {
          active = false;
          pushState({warning:'需要人工验证，已暂停'});
          return;
        }
        if (attempts++ >= 2) {
          pushState({message:'后台播放反复暂停，请回到页面检查播放器'});
          return;
        }
        try {
          await v.play();
        } catch {
          if (active) pushState({ message:'浏览器未允许后台播放，请回到页面继续' });
        }
      }, 350);
    });

    v.addEventListener('ratechange', () => {
      pushState();
    });

    v.addEventListener('volumechange', () => {
      pushState();
    });

    v.addEventListener('timeupdate', () => {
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

    v.addEventListener('ended', () => {
      if (!active || endedSent) return;
      endedSent = true;
      pushState({ ended: true, message: '本视频播放完毕，准备切换下一任务…' });
      void sendToBackground('VIDEO_ENDED', undefined).catch(() => {});
    });
  };

  const initialVideo = findVideo();
  if (initialVideo) bindVideoElement(initialVideo);

  // 向 SW 报到（携带是否已完成任务点）
  void sendToBackground('VIDEO_HELLO', {
    alreadyFinished: isFrameJobFinished(),
    hasVideo: Boolean(initialVideo),
  }).catch(() => {});

  // 监听异步挂载的视频标签
  if (!initialVideo) {
    const observer = new MutationObserver(() => {
      const v = findVideo();
      if (v) {
        observer.disconnect();
        bindVideoElement(v);
        void sendToBackground('VIDEO_HELLO', {
          alreadyFinished: isFrameJobFinished(),
          hasVideo: true,
        }).catch(() => {});
        pushState();
      }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    window.setTimeout(() => observer.disconnect(), 30_000);
  }

  onMessage('VIDEO_CMD', async (cmd) => {
    const v = boundVideo ?? findVideo();
    if (v && boundVideo !== v) bindVideoElement(v);

    switch (cmd.action) {
      case 'start': {
        cancelResume();
        attempts = 0;
        active = true;
        if (typeof cmd.rate === 'number') targetRate = clampVideoRate(cmd.rate);
        if (typeof cmd.muted === 'boolean') targetMuted = cmd.muted;
        if (!v) {
          pushState({ message: '未找到 <video> 播放器（等待加载）' });
          return { ok: true };
        }
        await tryPlay(v);
        return { ok: true };
      }
      case 'stop': {
        cancelResume();
        active = false;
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
}
