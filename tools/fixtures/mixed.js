// Loaded separately in the study page, the quiz iframe and both player documents.
import { bindChapter } from '../../entrypoints/content/chapterFlow';
import { registerChapter } from '../../entrypoints/content/chapterQuiz';
import { startChapterNavigator } from '../../entrypoints/content/chapterNav';
import { startVideoHelper } from '../../entrypoints/content/video';
import { VideoSession } from '../../shared/videoSession';
import { createRouter } from '../../shared/messaging';

function check(ok, reason) {
  if (!ok) throw Error(reason);
}
window.route = createRouter();
addEventListener('error', e => top.finish(e.message));
addEventListener('unhandledrejection', e => top.finish(String(e.reason)));

function dispatch(target, type, payload) {
  return new Promise((resolve, reject) => {
    const accepted = target.route({ __zhida: true, type, payload: structuredClone(payload) }, {},
      reply => reply.ok ? resolve(structuredClone(reply.data)) : reject(Error(reply.error)));
    if (!accepted) reject(Error('未路由 ' + type));
  });
}

function study() {
  const empty = new URLSearchParams(location.search).get('scenario') === 'empty';
  const trace = [];
  window.record = event => trace.push(event);
  let finished = false;
  let detail = '';
  window.finish = error => {
    if (finished) return;
    finished = true;
    document.querySelector('#report').textContent =
      encodeURIComponent(JSON.stringify({ trace, error, detail }));
    void fetch('/finish');
  };
  setTimeout(() => finish('超时，未达到预期终态'), 24000);

  document.body.insertAdjacentHTML('beforeend', `
    <ul class="prev_ul"><li id="dct1" class="active">视频</li><li id="dct2">章节测验</li></ul>
    <div class="posCatalog_select posCatalog_active" id="cur1"><a>第一节</a></div>
    <div class="posCatalog_select" id="cur2"><a>第二节</a><i class="catalog_points_er">1</i></div>
    <iframe id="iframe" width="650" height="520"></iframe>`);
  const frame = document.querySelector('#iframe');
  const player = id => '/ananas/modules/video/?chapterId=' + id;
  document.querySelector('#dct2').onclick = () => {
    record('quiz');
    document.querySelector('#dct1').classList.remove('active');
    document.querySelector('#dct2').classList.add('active');
    frame.src = '/quiz?chapterId=1';
  };
  document.querySelector('#cur2 a').onclick = () => {
    record('chapter2');
    document.querySelector('#cur1').classList.remove('posCatalog_active');
    document.querySelector('#cur2').classList.add('posCatalog_active');
    document.querySelector('#dct2').remove();
    document.querySelector('#dct1').classList.add('active');
    frame.src = player(2);
  };

  const root = document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'open' });
  root.innerHTML = ['chapter-row','chapter','mixed-note','v-start','v-stop','stop','v-next','start','current']
    .map(k => '<button id="zd-' + k + '"></button>').join('');
  window.confirm = message => {
    check(['自动提交','视频弹题','章节测验','重做','覆盖成绩'].every(part=>message.includes(part)), '意外的启动确认 ' + message);
    record('consent');
    return true;
  };

  const child = (id, type, data) => {
    check(id === 1, '错误的目标 frame ' + id);
    return dispatch(frame.contentWindow, type, data);
  };
  startChapterNavigator();
  const session = new VideoSession('local', {
    active: false, rate: 1, muted: true, autoNext: true, mixed: false, completedCount: 0,
  }, {
    command: (id, cmd) => child(id, 'VIDEO_CMD', cmd),
    probe: id => child(id, 'VIDEO_PROBE'),
    navigate: () => dispatch(window, 'CHAPTER_NEXT'),
    status: () => dispatch(window, 'CHAPTER_STATUS'),
    emit: state => { detail = state.message; },
    save() {},
  });

  async function background(id, { type, payload: p }) {
    switch (type) {
      case 'MIXED_FLOW': return {};
      case 'VIDEO_HELLO': await session.hello(id, p); break;
      case 'VIDEO_STATE': session.update(id, p); break;
      case 'VIDEO_GONE': session.gone(id, p.instance); break;
      case 'VIDEO_ENDED':
        await session.ended(id, p.instance);
        if (trace.includes('ended2')) {
          record('count:' + session.state.completedCount);
          finish();
        }
        break;
      case 'QUERY_VIDEO_STATE': return { state: session.state, active: session.active };
      case 'VIDEO_CMD':
        record(p.action);
        if (p.action === 'start') check(p.mixed, '未启用联动');
        await session.command(p);
        if (p.action === 'stop' && !root.querySelector('#zd-chapter').disabled) {
          detail = root.querySelector('#zd-mixed-note').textContent;
          check(empty && trace.includes('blocked') && !session.active, '联动意外停止');
          setTimeout(() => finish(), 1200);
        }
        break;
      case 'CHAPTER_NEXT':
        record('next');
        return session.next();
      case 'CHAPTER': {
        check(id === 0 && p.round === 1, '错误的来源或轮次');
        const reply = await child(p.action === 'probe' ? 1 : p.frame, type, p);
        detail = p.action + ': ' + reply.status + ' ' + reply.message;
        if (p.action === 'probe' && reply.status === 'ready') record('probe');
        if (p.action === 'solve' && reply.status === 'end') record('blocked');
        if (p.action === 'result' && reply.status === 'complete') {
          check(reply.message.includes('100/100'), '未识别满分 ' + reply.message);
          record('grade:100');
        }
        return { ...reply, frame: 1 };
      }
      case 'ANSWER_ONE': {
        const q = p.question;
        const key = { 100: 'B', 101: 'A' }[q.id];
        check(id === 1 && key && q.type === 'single' &&
          q.options.map(o => o.key).join('') === 'AB', '解析结果异常 ' + JSON.stringify(q));
        record('answer' + q.id);
        if (empty && q.id === '101') return { answer: null, reason: '本地模拟留空' };
        return { answer: { questionId: q.id, selections: [key] } };
      }
      case 'ENGINE_STATE':
        if (!p.active) {
          detail = JSON.stringify(p);
          check(p.phase === 'done' && p.total === 2 && p.failed === 0 &&
            p.empty === Number(empty) && p.done === (empty ? 1 : 2), '回填统计错误');
          record('filled:' + frame.contentWindow.readAnswers());
        }
        break;
      default: throw Error('未模拟的消息 ' + type);
    }
    return { ok: true };
  }
  window.background = async (id, msg) => {
    try {
      return { ok: true, data: structuredClone(await background(id, msg)) };
    } catch (error) {
      finish(String(error));
      return { ok: false, error: String(error) };
    }
  };
  bindChapter(root, () => false);
  frame.src = player(1);
  root.querySelector('#zd-chapter').click();
}

function quiz() {
  const question = (id, stem) => `
    <div class="singleQuesId" id="question${id}"><div class="TiMu newTiMu" data="0">
      <div class="Zy_TItle"><span>【单选题】</span><p>${stem}</p></div>
      <ul class="Zy_ulTop">${['A','B'].map((k, i) => `
        <li onclick="addChoice(this);"><label><span class="num_option" data="${k}" name="answer${id}">${k}</span></label>
          <a class="after">${i + 1}</a></li>`).join('')}</ul>
      <input type="hidden" id="answer${id}">
    </div></div>`;
  document.body.innerHTML = '<div>本地算术练习</div><div>题量:2 满分:100</div>' +
    question(100, '一加一等于几') + question(101, '二减一等于几') + '<button>提交</button>';
  // The parser uses the addChoice attribute as a marker. Bind locally under strict CSP.
  for (const li of document.querySelectorAll('li')) {
    li.onclick = () => {
      const key = li.querySelector('span');
      li.parentElement.querySelector('.check_answer')?.classList.remove('check_answer');
      key.classList.add('check_answer');
      document.getElementById(key.getAttribute('name')).value = key.getAttribute('data');
    };
  }
  window.readAnswers = () => [...document.querySelectorAll('.TiMu')].map(el => {
    const value = el.querySelector('input').value;
    const marked = [...el.querySelectorAll('.check_answer')].map(s => s.getAttribute('data')).join('');
    check(value === marked, '选中项与隐藏值不一致');
    return value || '_';
  }).join('');
  document.querySelector('button').onclick = () => {
    top.record('submit');
    check(readAnswers() === 'BA', '答案不完整或错误时提交');
    document.body.insertAdjacentHTML('beforeend',
      '<div role="dialog">是否提交？<button>取消</button><button>确定</button></div>');
    document.querySelector('[role=dialog] button:last-child').onclick = () => {
      top.record('confirm');
      check(readAnswers() === 'BA', '确认时答案已变化');
      document.body.innerHTML = '<div>本地算术练习</div><div>得分:100/100</div><button>重做</button>';
      document.querySelector('button').onclick = () => top.finish('满分后意外重做');
    };
  };
  registerChapter();
}

function video() {
  const id = new URLSearchParams(location.search).get('chapterId');
  const v = document.body.appendChild(document.createElement('video'));
  v.muted = true;
  for (const event of ['playing', 'ended']) {
    v.addEventListener(event, e => {
      check(e.isTrusted, '非原生媒体事件');
      top.record(event + id);
    });
  }
  v.onerror = () => top.finish('本地媒体加载失败 ' + v.error?.message);
  v.src = '/clip.wav';
  startVideoHelper();
}

if (window === top) study();
else if (location.pathname === '/quiz') quiz();
else video();
