import { startVideoHelper } from '../../entrypoints/content/video';
import { createRouter } from '../../shared/messaging';

const video = document.querySelector('video');
const player = video.closest('.video-js');
const trace = [];
const stem = '下列哪些数字是偶数';
let instance;
let pausedAt;
let resumedAt;
let overlay;
let finished = false;

function finish(error) {
  if (finished) return;
  finished = true;
  document.querySelector('#report').textContent =
    encodeURIComponent(JSON.stringify({ trace, error, pausedAt, resumedAt }));
  void fetch('/finish');
}

function check(ok, message) {
  if (!ok) {
    finish(message);
    throw Error(message);
  }
}

addEventListener('error', e => finish(e.message || '页面脚本错误'));
addEventListener('unhandledrejection', e => finish(String(e.reason)));
setTimeout(() => finish('片中测验超时，最后事件为 ' + trace.at(-1)), 24000);
video.onerror = () => finish('本地媒体加载失败 ' + video.error?.message);

window.background = async ({ type, payload }) => {
  let data = { ok: true };
  if (type === 'VIDEO_HELLO') {
    check(payload.hasVideo && payload.instance, '播放器未注册');
    instance = payload.instance;
    trace.push('hello');
  } else if (type === 'ANSWER_ONE') {
    check(overlay?.isConnected && video.paused, '未在暂停弹题期间求解');
    const q = payload?.question;
    check(q?.id && q.type === 'multiple' && q.stem?.includes(stem) &&
      q.options?.map(o => o.key).join('') === 'ABCD', '弹题解析异常 ' + JSON.stringify(q));
    trace.push('answer');
    data = { answer: { questionId: q.id, selections: ['A', 'C', 'D'] } };
  } else if (type === 'VIDEO_ENDED') {
    check(payload.instance === instance && video.ended, '结束消息与原播放器不符');
    trace.push('VIDEO_ENDED');
    finish();
  }
  return { ok: true, data };
};

function showQuiz() {
  overlay = document.createElement('div');
  overlay.className = 'ans-videoquiz';
  overlay.innerHTML = `
    <div>多选题</div>
    <p>${stem}？</p>
    <label><input type="checkbox" value="A">A、2</label>
    <label><input type="checkbox" value="B">B、3</label>
    <label><input type="checkbox" value="C">C、4</label>
    <label><input type="checkbox" value="D">D、6</label>
    <button type="button">提交</button>`;
  overlay.querySelector('button').onclick = () => {
    const selected = [...overlay.querySelectorAll('input:checked')].map(el => el.value).join('');
    trace.push('submit:' + selected);
    check(video.paused && overlay.isConnected, '遮罩关闭或视频恢复后才提交');
    check(selected === 'ACD', '提交的实际勾选项错误 ' + selected);
    overlay.remove();
    trace.push('removed');
    // Intentionally no play(), seek, or second VIDEO_CMD. The helper must resume.
  };
  player.append(overlay);
  trace.push('quiz');
}

video.addEventListener('playing', e => {
  check(e.isTrusted && video.isConnected && !video.paused, '无效的播放事件');
  if (pausedAt === undefined) {
    trace.push('playing');
    return;
  }
  check(!overlay.isConnected && trace.at(-1) === 'removed', '提交前提前续播或重复续播');
  resumedAt = video.currentTime;
  trace.push('resumed');
});

video.addEventListener('timeupdate', () => {
  if (pausedAt !== undefined || video.paused || !(video.currentTime >= video.duration * 0.4)) return;
  video.pause();
  pausedAt = video.currentTime;
  check(video.paused && pausedAt > 0 && pausedAt < video.duration, '未在视频中途暂停');
  trace.push('pause');
  showQuiz();
});

video.addEventListener('ended', e => {
  check(e.isTrusted && video.ended && video.isConnected && resumedAt !== undefined &&
    video.currentTime > resumedAt, '原视频未续播至结束');
  trace.push('ended');
});

video.src = '/clip.wav';
const route = createRouter();
startVideoHelper();
check(instance, '未收到 VIDEO_HELLO');
trace.push('start');
const accepted = route({
  __zhida: true, type: 'VIDEO_CMD', payload: { action: 'start', mixed: true, muted: true },
}, {}, reply => {
  check(reply.ok && reply.data?.playing, '启动失败 ' + JSON.stringify(reply));
});
check(accepted, 'VIDEO_CMD 未注册');
