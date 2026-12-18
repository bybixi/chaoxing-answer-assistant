// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { detectVerificationGate } from '../shared/videoUtils';
import { detectRole } from '../entrypoints/content/role';
import { WORK_URL_PATTERN } from '../entrypoints/content/parse/selectors';
import { paperMax, readGrade, readPaper, submitted } from '../entrypoints/content/chapterScore';
import { isReadOnlyReviewPage } from '../entrypoints/content/engine';
import { isExamStylePage, parseAllExamQuestions } from '../entrypoints/content/parse/exam';
import { fillExamChoice } from '../entrypoints/content/fill/exam';
import { taskStatus } from '../entrypoints/content/chapterNav';
import { VideoSession } from '../shared/videoSession';
import { startVideoHelper } from '../entrypoints/content/video';
import { bindChapter } from '../entrypoints/content/chapterFlow';
import { registerChapter } from '../entrypoints/content/chapterQuiz';
import { findSafeConfirmDialog } from '../entrypoints/content/confirmDialog';

const msgMocks = vi.hoisted(() => ({
  send: vi.fn(async (_t?: string, _p?: any): Promise<any> => ({ ok: true })),
  register: vi.fn(),
  runWhole: vi.fn(),
  stopWhole: vi.fn(),
}));

vi.mock('../shared/messaging', () => ({
  sendToBackground: msgMocks.send,
  onMessage: (type: string, fn: any) => {
    msgMocks.register(type, fn);
  },
}));
vi.mock('../entrypoints/content/wholePage', () => ({
  runWholePage: msgMocks.runWhole,
  stopWholePage: msgMocks.stopWhole,
}));
vi.mock('../shared/storage', () => ({
  getSettings: vi.fn(async () => ({ enabled: true, autoRun: true, concurrency: 2, minGapMs: 0, maxGapMs: 0, maxPerMinute: 60 })),
}));

afterEach(() => {
  window.dispatchEvent(new Event('pagehide'));
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  msgMocks.send.mockReset();
  msgMocks.send.mockResolvedValue({ ok: true });
  msgMocks.register.mockReset();
  msgMocks.runWhole.mockReset();
  msgMocks.stopWhole.mockReset();
  document.body.innerHTML = '';
});

describe('一条龙联动 · 验证弹窗与子页面识别修复', () => {
  it('隐藏祖先容器内的预渲染验证码弹窗不会误触发拦截', () => {
    document.body.innerHTML = `
      <div class="maskDiv" style="display:none">
        <div class="cx-dialog" style="display:block">请输入验证码完成安全验证</div>
      </div>
      <div hidden><div id="validate"><img src="x"></div></div>
    `;
    expect(detectVerificationGate(document)).toBe(false);

    (document.querySelector('.maskDiv') as HTMLElement).style.display = 'block';
    expect(detectVerificationGate(document)).toBe(true);
  });

  it('WORK_URL_PATTERN 与 detectRole 排除 cards 和模块外壳，保留真实答题页', () => {
    expect(WORK_URL_PATTERN.test('https://mooc1.chaoxing.com/mooc-ans/knowledge/cards?courseid=1')).toBe(false);
    expect(WORK_URL_PATTERN.test('https://mooc1.chaoxing.com/mooc-ans/work/doHomeWorkNew?courseId=1')).toBe(true);
    expect(WORK_URL_PATTERN.test('https://mooc1.chaoxing.com/api/work?workId=123')).toBe(true);
    expect(WORK_URL_PATTERN.test('https://mooc1.chaoxing.com/mooc2/work/dowork?id=1')).toBe(true);

    // 顶层无题目时为 shell
    expect(detectRole()).toBe('shell');
  });
});

describe('一条龙联动 · 章节测验兼容与已完成跳过', () => {
  beforeEach(() => {
    msgMocks.send.mockResolvedValue({ ok: true });
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
  });

  it('paperMax 与 readGrade 兼容分数后的中文标点分隔符', () => {
    expect(paperMax('第一章测验\n题量：5 满分：100，截止日期：2026-12-31')).toBe(100);
    expect(readGrade('满分：100，得分：95，状态：已完成')).toEqual({ score: 95, max: 100 });
  });

  it('支持多选 .num_option_dx/.check_answer_dx 与判断 .Zy_ulBottom 解析回填', async () => {
    document.body.innerHTML = `
      <div class="singleQuesId" id="question201"><div class="TiMu" data="1">
        <div class="Zy_TItle"><span>【多选题】</span><p>多选测试</p></div>
        <ul class="Zy_ulTop">
          <li onclick="addChoice(this)"><label><span class="num_option_dx check_answer_dx" data="A">A</span></label><a class="after">甲</a></li>
          <li onclick="addChoice(this)"><label><span class="num_option_dx" data="B">B</span></label><a class="after">乙</a></li>
          <li onclick="addChoice(this)"><label><span class="num_option_dx" data="C">C</span></label><a class="after">丙</a></li>
        </ul>
      </div></div>
      <div class="singleQuesId" id="question202"><div class="TiMu" data="3">
        <div class="Zy_TItle"><span>【判断题】</span><p>判断测试</p></div>
        <ul class="Zy_ulBottom">
          <li><label><span class="num_option" data="true">对</span></label></li>
          <li><label><span class="num_option" data="false">错</span></label></li>
        </ul>
      </div></div>
    `;
    expect(isExamStylePage()).toBe(true);
    const list = parseAllExamQuestions();
    expect(list).toHaveLength(2);
    expect(list[0].data.type).toBe('multiple');
    expect(list[1].data.type).toBe('judge');
    expect(list[1].data.options.map((o) => o.key)).toEqual(['对', '错']);

    // 绑定真实 toggle 逻辑（切 .check_answer_dx）
    for (const opt of list[0].optionInputs) {
      opt.label!.onclick = () => opt.input.classList.toggle('check_answer_dx');
    }
    const res = await fillExamChoice(list[0], ['B', 'C']);
    expect(res.ok).toBe(true);
    expect(document.querySelector('[data="A"]')!.classList.contains('check_answer_dx')).toBe(false);
    expect(document.querySelector('[data="B"]')!.classList.contains('check_answer_dx')).toBe(true);
    expect(document.querySelector('[data="C"]')!.classList.contains('check_answer_dx')).toBe(true);
  });

  it('无题量/满分元数据的 doHomeWorkNew 章节测验可正常探测、作答、提交与确认', async () => {
    document.body.innerHTML = `
      <div class="CeYan">
        <div class="ZyTop"><h3>1.2随堂测验</h3></div>
        <div class="singleQuesId" id="question300"><div class="TiMu" data="0">
          <div class="Zy_TItle"><span>【单选题】</span><p>地球是圆的吗</p></div>
          <ul class="Zy_ulTop">
            <li onclick="addChoice(this)"><label><span class="num_option" data="A">A</span></label><a class="after">是</a></li>
            <li onclick="addChoice(this)"><label><span class="num_option" data="B">B</span></label><a class="after">否</a></li>
          </ul>
          <input type="hidden" id="answer300">
        </div></div>
        <button id="submitBtn">提交本次作业</button>
      </div>
    `;
    const submitSpy = vi.fn(() => {
      document.body.innerHTML = '<div class="CeYan"><h3>1.2随堂测验</h3><div>已提交</div><button>重做</button></div>';
    });
    document.querySelector<HTMLButtonElement>('#submitBtn')!.onclick = submitSpy;
    msgMocks.runWhole.mockImplementation(async () => {
      document.querySelector<HTMLInputElement>('#answer300')!.value = 'A';
      document.querySelector('[data="A"]')!.classList.add('check_answer');
      return { phase: 'done', total: 1, done: 1, empty: 0, failed: 0 };
    });

    registerChapter();
    const handler = msgMocks.register.mock.calls.findLast(([t]) => t === 'CHAPTER')![1];
    const probe = await handler({ action: 'probe', round: 1, token: 'tok' });
    expect(probe).toMatchObject({ status: 'ready', title: '1.2随堂测验' });
    const solve = await handler({ action: 'solve', round: 1, token: 'tok', frame: 5, title: '1.2随堂测验' });
    expect(solve.status).toBe('ready');
    const sub = await handler({ action: 'submit', round: 1, token: 'tok', frame: 5, title: '1.2随堂测验' });
    expect(sub.status).toBe('wait');
    expect(submitSpy).toHaveBeenCalledTimes(1);
    const res = await handler({ action: 'result', round: 1, token: 'tok', frame: 5, title: '1.2随堂测验' });
    expect(res.status).toBe('complete');
  });

  it('已完成测验（无提交按钮且已提交/有成绩）probe 返回 alreadyDone，联动自动跳下一节', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('confirm', () => true);
    document.body.innerHTML = '<ul class="prev_ul"><li id="dct1" class="active">课后作业</li><li id="dct2">下一节视频</li></ul>';
    expect(taskStatus()).toBe('quiz');

    const root = document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'open' });
    root.innerHTML = ['chapter-row', 'chapter', 'mixed-note', 'v-start', 'v-stop', 'stop', 'v-next', 'start', 'current']
      .map((k) => '<button id="zd-' + k + '"></button>')
      .join('');

    const actions: string[] = [];
    msgMocks.send.mockImplementation(async (type, p) => {
      if (type === 'CHAPTER') {
        actions.push(p.action);
        return { status: 'complete', alreadyDone: true, frame: 5, message: '本节测验已完成' };
      }
      if (type === 'CHAPTER_NEXT') {
        actions.push('next');
        document.querySelector('#dct1')!.classList.remove('active');
        document.querySelector('#dct2')!.classList.add('active');
        return { ok: true, message: '已切换' };
      }
      if (type === 'VIDEO_CMD') {
        actions.push('video:' + p.action);
        return { ok: true };
      }
      return {};
    });

    bindChapter(root, () => false, { getVideoOptions: () => ({ rate: 2, muted: true }) });
    root.querySelector<HTMLButtonElement>('#zd-chapter')!.click();
    await vi.advanceTimersByTimeAsync(3500);
    root.querySelector<HTMLButtonElement>('#zd-v-stop')!.click();
    expect(actions).toEqual(['video:stop', 'probe', 'next', 'video:start', 'video:stop']);
  });

  it('同页视频播完后检测到同页测验时交由联动做题，不提前跳过测验', async () => {
    vi.useFakeTimers();
    const command = vi.fn(async () => ({ ok: true as const, playing: true }));
    const navigate = vi.fn(async () => ({ ok: true, message: 'ok' }));
    const hasQuiz = vi.fn(async () => true);
    const session = new VideoSession(
      'c1',
      { active: false, autoNext: true, mixed: true, muted: true, rate: 1.5, completedCount: 0 },
      {
        command,
        navigate,
        status: async () => ({ kind: 'unknown', key: 'k1' }),
        hasQuiz,
        emit: vi.fn(),
        save: vi.fn(),
      },
    );
    await session.hello(1, { instance: 'v1', hasVideo: true });
    await session.command({ action: 'start', mixed: true });
    await session.ended(1, 'v1');
    expect(hasQuiz).toHaveBeenCalledTimes(1);
    expect(navigate).not.toHaveBeenCalled();
    expect(session.state?.yieldQuiz).toBe(true);
  });

  it('视频页慢缓冲（readyState 延迟到达 2）与窗口失焦暂停能自动恢复播放', async () => {
    vi.useFakeTimers();
    document.body.innerHTML = '<video src="/stream.mp4"></video>';
    const v = document.querySelector('video')!;
    let paused = true;
    let readyState = 1;
    let focused = true;
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
    vi.spyOn(v, 'paused', 'get').mockImplementation(() => paused);
    vi.spyOn(v, 'readyState', 'get').mockImplementation(() => readyState);
    const play = vi.spyOn(v, 'play').mockImplementation(async () => {
      paused = false;
    });
    vi.spyOn(v, 'pause').mockImplementation(() => {
      paused = true;
    });

    startVideoHelper();
    const cmd = msgMocks.register.mock.calls.findLast(([t]) => t === 'VIDEO_CMD')![1];
    const startPromise = cmd({ action: 'start', mixed: true });
    await vi.advanceTimersByTimeAsync(750);
    readyState = 3;
    await vi.advanceTimersByTimeAsync(200);
    expect((await startPromise).playing).toBe(true);

    // 模拟切到其它软件窗口（blur + hasFocus=false，但 tab 仍可见），平台触发暂停应自动恢复
    focused = false;
    window.dispatchEvent(new Event('blur'));
    paused = true;
    v.dispatchEvent(new Event('pause'));
    await vi.advanceTimersByTimeAsync(500);
    expect(play).toHaveBeenCalledTimes(2);
  });

  it('taskStatus 能识别多样化的测验/资料标签名称', () => {
    document.body.innerHTML = '<ul class="prev_ul"><li class="active">1.2 随堂测试</li></ul>';
    expect(taskStatus()).toBe('quiz');
    document.body.innerHTML = '<ul class="prev_ul"><li class="active">学习资料</li></ul>';
    expect(taskStatus()).toBe('document');
    document.body.innerHTML = '<ul class="prev_ul"><li class="active">课后作业</li></ul>';
    expect(taskStatus()).toBe('quiz');
  });

  it('非标准标签名（如 1.1 导论）下视频播完触发 yieldQuiz，联动自动做题并切到下一章', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('confirm', () => true);
    document.body.innerHTML = `
      <ul class="prev_ul"><li id="dct1" class="active">1.1 导论</li></ul>
      <div class="posCatalog_select posCatalog_active" id="cur1"><a>第一节</a></div>
      <div class="posCatalog_select" id="cur2"><a>第二节</a></div>
    `;
    const root = document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'open' });
    root.innerHTML = ['chapter-row', 'chapter', 'mixed-note', 'v-start', 'v-stop', 'stop', 'v-next', 'start', 'current']
      .map((k) => '<button id="zd-' + k + '"></button>')
      .join('');

    const actions: string[] = [];
    let yielded = true;
    msgMocks.send.mockImplementation(async (type, p) => {
      if (type === 'VIDEO_CMD') {
        actions.push('video:' + p.action);
        return { ok: true };
      }
      if (type === 'QUERY_VIDEO_STATE') {
        if (yielded) {
          yielded = false;
          return { state: { active: true, yieldQuiz: true, message: '进入同页测验' }, active: true };
        }
        return { state: { active: true, playing: true }, active: true };
      }
      if (type === 'CHAPTER') {
        actions.push('quiz:' + p.action);
        if (p.action === 'submit') return { status: 'wait', frame: 7, title: '导论测验', message: '等待' };
        if (p.action === 'result') return { status: 'complete', frame: 7, title: '导论测验', message: '100/100' };
        return { status: 'ready', frame: 7, title: '导论测验', resume: { count: 2, max: 100 }, message: 'ok' };
      }
      if (type === 'CHAPTER_NEXT') {
        actions.push('next');
        document.querySelector('#cur1')!.classList.remove('posCatalog_active');
        document.querySelector('#cur2')!.classList.add('posCatalog_active');
        return { ok: true, message: '已切换' };
      }
      return {};
    });

    bindChapter(root, () => false);
    root.querySelector<HTMLButtonElement>('#zd-chapter')!.click();
    await vi.advanceTimersByTimeAsync(9000);
    root.querySelector<HTMLButtonElement>('#zd-v-stop')!.click();

    expect(actions).toEqual([
      'video:start',
      'video:stop',
      'quiz:probe',
      'quiz:solve',
      'quiz:submit',
      'quiz:result',
      'next',
      'video:start',
      'video:stop',
    ]);
  });

  it('VIDEO_CMD start 到达时若页面刚插入新 video，直接绑定并开播而非报播放器替换失败', async () => {
    vi.useFakeTimers();
    document.body.innerHTML = '';
    startVideoHelper();
    const cmd = msgMocks.register.mock.calls.findLast(([t]) => t === 'VIDEO_CMD')![1];

    // 模拟 Video.js 延迟挂载 <video>
    document.body.innerHTML = '<video src="/late.mp4"></video>';
    const v = document.querySelector('video')!;
    let paused = true;
    vi.spyOn(v, 'paused', 'get').mockImplementation(() => paused);
    vi.spyOn(v, 'readyState', 'get').mockReturnValue(4);
    vi.spyOn(v, 'play').mockImplementation(async () => {
      paused = false;
    });

    const reply = await cmd({ action: 'start', mixed: true });
    expect(reply.playing).toBe(true);
  });

  it('chapterQuiz probe 识别已提交/已出分无提交按钮页面为 alreadyDone', async () => {
    document.body.innerHTML = '<h2>第一章测验</h2><div>题量：5 满分：100</div><div>得分：100/100</div><button>重做</button>';
    registerChapter();
    const handler = msgMocks.register.mock.calls.findLast(([t]) => t === 'CHAPTER')![1];
    const res = await handler({ action: 'probe', round: 1, token: 'done-check' });
    expect(res).toMatchObject({ status: 'complete', alreadyDone: true });
  });

  it('顶层学习页弹出的「提示 · 确认提交?」弹窗会被联动自动确认一次并切到下一节', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('confirm', () => true);
    document.body.innerHTML = `
      <ul class="prev_ul"><li id="dct1" class="active">2.2.3 练习题</li><li id="dct2">2.3.1 视频</li></ul>
    `;
    const root = document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'open' });
    root.innerHTML = ['chapter-row', 'chapter', 'mixed-note', 'v-start', 'v-stop', 'stop', 'v-next', 'start', 'current']
      .map((k) => '<button id="zd-' + k + '"></button>')
      .join('');

    let confirmed = false;
    const okClick = vi.fn(() => {
      confirmed = true;
      document.querySelector('.maskDiv')?.remove();
    });

    const actions: string[] = [];
    msgMocks.send.mockImplementation(async (type, p) => {
      if (type === 'VIDEO_CMD') {
        actions.push('video:' + p.action);
        return { ok: true };
      }
      if (type === 'CHAPTER') {
        actions.push('quiz:' + p.action);
        if (p.action === 'submit') {
          document.body.insertAdjacentHTML(
            'beforeend',
            `<div class="maskDiv" style="display:block">
               <div class="popDiv wid440">
                 <div class="popHead"><p>提示</p></div>
                 <p class="popWord">确认提交?</p>
                 <div class="popBottom"><a class="btnCancel">取消</a><a class="jb_btn">提交</a></div>
               </div>
             </div>`,
          );
          document.querySelector<HTMLElement>('.jb_btn')!.onclick = okClick;
          return { status: 'wait', frame: 9, title: '2.2.3练习题', message: '已点击提交，等待平台确认' };
        }
        if (p.action === 'result') {
          return confirmed
            ? { status: 'complete', frame: 9, title: '2.2.3练习题', message: '第1轮得分 100/100' }
            : { status: 'wait', frame: 9, title: '2.2.3练习题', message: '等待提交完成，请检查是否有确认弹窗' };
        }
        return { status: 'ready', frame: 9, title: '2.2.3练习题', resume: { count: 5, max: 100 }, message: 'ok' };
      }
      if (type === 'CHAPTER_NEXT') {
        actions.push('next');
        document.querySelector('#dct1')!.classList.remove('active');
        document.querySelector('#dct2')!.classList.add('active');
        return { ok: true, message: '已切换' };
      }
      return {};
    });

    bindChapter(root, () => false);
    root.querySelector<HTMLButtonElement>('#zd-chapter')!.click();
    await vi.advanceTimersByTimeAsync(7000);
    root.querySelector<HTMLButtonElement>('#zd-v-stop')!.click();

    expect(okClick).toHaveBeenCalledTimes(1);
    expect(actions).toContain('next');
    expect(actions.at(-2)).toBe('video:start');
  });

  it('findSafeConfirmDialog 支持无标准类名的 fixed 弹窗，且拒绝含未答/扣分警告的弹窗', () => {
    document.body.innerHTML = `
      <div id="customModal" style="position:fixed;display:block">
        <div>提示</div><div>确认提交?</div>
        <button>取消</button><button id="okBtn">提交</button>
      </div>
    `;
    const match = findSafeConfirmDialog('submit', document);
    expect(match?.ok.id).toBe('okBtn');

    document.body.innerHTML = `
      <div class="popDiv" style="display:block">
        <div>提示</div><div>还有2题未作答，确认提交?</div>
        <button>取消</button><button>提交</button>
      </div>
    `;
    expect(findSafeConfirmDialog('submit', document)).toBeNull();
  });

  it('Edge 效率模式在切后台 60 秒后暂停静音视频仍可自动恢复，拦截自动播放时给出 Edge 指引', async () => {
    vi.useFakeTimers();
    document.body.innerHTML = '<video src="/edge.mp4"></video>';
    const v = document.querySelector('video')!;
    let paused = true;
    let hidden = false;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    vi.spyOn(v, 'paused', 'get').mockImplementation(() => paused);
    vi.spyOn(v, 'readyState', 'get').mockReturnValue(4);
    const play = vi.spyOn(v, 'play').mockImplementation(async () => {
      paused = false;
    });
    vi.spyOn(v, 'pause').mockImplementation(() => {
      paused = true;
    });

    startVideoHelper();
    const cmd = msgMocks.register.mock.calls.findLast(([t]) => t === 'VIDEO_CMD')![1];
    expect((await cmd({ action: 'start', mixed: true })).playing).toBe(true);

    // 切后台 60 秒后（> 5s）被 Edge 效率模式暂停，仍自动恢复
    hidden = true;
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(60_000);
    paused = true;
    v.dispatchEvent(new Event('pause'));
    await vi.advanceTimersByTimeAsync(500);
    expect(play).toHaveBeenCalledTimes(2);

    // 模拟 Edge 媒体自动播放被设为阻止（NotAllowedError）
    paused = true;
    const blocked = Object.assign(new Error('not allowed'), { name: 'NotAllowedError' });
    play.mockRejectedValue(blocked);
    const failed = cmd({ action: 'start', mixed: true });
    await vi.advanceTimersByTimeAsync(2000);
    const res = await failed;
    expect(res.playing).toBe(false);
    expect(res.reason).toContain('Edge');
  });

  it('真实学习通已批阅结果页（已完成 + 第1次作答 本次成绩100分 + 重做 (剩余 2 次)）可立即确认并切节', async () => {
    const real241 = [
      '章节测验',
      '已完成',
      '2.4',
      '',
      '题量: 5 满分: 100.0',
      '',
      '重做 (剩余 2 次)',
      '第1次作答 本次成绩100分',
      '一. 单选题（共5题）',
    ].join('\n');
    expect(readPaper(real241)).toEqual({ title: '2.4', count: 5 });
    expect(paperMax(real241)).toBe(100);
    expect(readGrade(real241)).toEqual({ score: 100, max: 100 });
    expect(submitted(real241)).toBe(true);

    // 无重做按钮的 3.1.1 真实批阅页文本
    const real311 = '章节测验\n已完成\n3.1 练习题\n\n题量: 3 满分: 100.0\n\n第1次作答 本次成绩100分\n一. 单选题（共3题）';
    expect(readPaper(real311)).toEqual({ title: '3.1练习题', count: 3 });
    expect(readGrade(real311)).toEqual({ score: 100, max: 100 });
    expect(submitted(real311)).toBe(true);

    // 负向用例：活跃页未完成/进度文本不得误判为已提交
    expect(submitted('章节测验\n未完成\n2.4\n题量: 5 满分: 100.0')).toBe(false);
    expect(submitted('章节测验\n待完成\n2.4\n题量: 5 满分: 100.0')).toBe(false);
    expect(submitted('章节测验\n已完成 0/5\n2.4\n题量: 5 满分: 100.0')).toBe(false);

    // 刷新后 resumedResult() 应立即返回 complete，不再卡在「等待明确的提交结果」
    document.body.innerHTML = `
      <div>章节测验</div>
      <div>已完成</div>
      <div>2.4</div>
      <div>题量: 5 满分: 100.0</div>
      <a id="retryBtn">重做 (剩余 2 次)</a>
      <div>第1次作答 本次成绩100分</div>
    `;
    registerChapter();
    const handler = msgMocks.register.mock.calls.findLast(([t]) => t === 'CHAPTER')![1];
    const resumed = await handler({
      action: 'result',
      round: 1,
      token: 'tok-real',
      frame: 5,
      title: '2.4',
      resume: { count: 5, max: 100 },
    });
    expect(resumed).toMatchObject({ status: 'complete', message: '刷新后确认得分 100/100' });

    // probe 直接进入已完成结果页时也识别为 alreadyDone
    const probed = await handler({ action: 'probe', round: 1, token: 'tok-probe' });
    expect(probed).toMatchObject({ status: 'complete', alreadyDone: true });
  });

  it('未满分结果页带「重做 (剩余 2 次)」可触发第2轮重做；剩余0次不重做', async () => {
    document.body.innerHTML = `
      <div class="CeYan">
        <div>2.4</div><div>题量: 1 满分: 100.0</div>
        <div class="singleQuesId" id="question401"><div class="TiMu" data="0">
          <div class="Zy_TItle"><span>【单选题】</span><p>测试题</p></div>
          <ul class="Zy_ulTop">
            <li onclick="addChoice(this)"><label><span class="num_option" data="A">A</span></label><a class="after">甲</a></li>
            <li onclick="addChoice(this)"><label><span class="num_option" data="B">B</span></label><a class="after">乙</a></li>
          </ul>
          <input type="hidden" id="answer401">
        </div></div>
        <button id="submitBtn">提交</button>
      </div>
    `;
    const retryClick = vi.fn();
    document.querySelector<HTMLButtonElement>('#submitBtn')!.onclick = () => {
      document.body.innerHTML = `
        <div>章节测验</div><div>已完成</div><div>2.4</div>
        <div>题量: 1 满分: 100.0</div>
        <a id="retryBtn">重做 (剩余 2 次)</a>
        <div>第1次作答 本次成绩80分</div>
      `;
      document.querySelector<HTMLElement>('#retryBtn')!.onclick = retryClick;
    };
    msgMocks.runWhole.mockImplementation(async () => {
      document.querySelector<HTMLInputElement>('#answer401')!.value = 'A';
      document.querySelector('[data="A"]')!.classList.add('check_answer');
      return { phase: 'done', total: 1, done: 1, empty: 0, failed: 0 };
    });

    registerChapter();
    const handler = msgMocks.register.mock.calls.findLast(([t]) => t === 'CHAPTER')![1];
    expect((await handler({ action: 'probe', round: 1, token: 'r1' })).status).toBe('ready');
    expect((await handler({ action: 'solve', round: 1, token: 'r1', frame: 3, title: '2.4' })).status).toBe('ready');
    await handler({ action: 'submit', round: 1, token: 'r1', frame: 3, title: '2.4' });
    const res = await handler({ action: 'result', round: 1, token: 'r1', frame: 3, title: '2.4' });
    expect(res.status).toBe('retry');
    expect(retryClick).toHaveBeenCalledTimes(1);
  });

  it('进入仅有已完成视频（ans-job-finished）的标签页可直接识别为 document 并切节，不等待 30 秒超时', async () => {
    vi.useFakeTimers();
    const cardDoc = document.implementation.createHTMLDocument('card');
    Object.defineProperty(cardDoc, 'URL', {
      value: 'https://mooc1.chaoxing.com/knowledge/cards?courseid=1&knowledgeid=10&num=1',
      configurable: true,
    });
    Object.defineProperty(cardDoc, 'readyState', { value: 'complete', configurable: true });
    cardDoc.body.innerHTML = `
      <div class="ans-cc">
        <div class="ans-attach-ct videoContainer ans-job-finished">
          <span class="ans-job-icon"></span>
          <iframe class="ans-insertvideo-online"></iframe>
        </div>
      </div>
    `;
    document.body.innerHTML = `
      <ul class="prev_ul"><li id="dct1">1视频</li><li id="dct2" class="active">2其他参考</li></ul>
      <iframe id="iframe"></iframe>
    `;
    const frame = document.querySelector<HTMLIFrameElement>('#iframe')!;
    Object.defineProperty(frame, 'contentDocument', { value: cardDoc, configurable: true });
    expect(taskStatus()).toBe('document');

    // 若同卡片还有一个未完成任务点图标，则不得误判为已完成文档
    cardDoc.querySelector('.ans-cc')!.insertAdjacentHTML(
      'beforeend',
      '<div class="ans-attach-ct videoContainer"><span class="ans-job-icon"></span></div>',
    );
    expect(taskStatus()).toBe('unknown');

    // VideoSession 收到 status.kind === 'document' 时，即使未就绪视频帧滞留也不触发 30 秒超时，立即切节
    const navigate = vi.fn(async () => ({ ok: true, message: 'ok' }));
    const session = new VideoSession(
      'c1',
      { active: false, autoNext: true, mixed: true, muted: true, rate: 1.25, completedCount: 0 },
      {
        command: vi.fn(async () => ({ ok: true as const, playing: true })),
        navigate,
        status: async () => ({ kind: 'document', key: 'k-dct2' }),
        emit: vi.fn(),
        save: vi.fn(),
      },
    );
    await session.command({ action: 'start', mixed: true });
    await session.hello(9, { instance: 'unready-finished', hasVideo: false, alreadyFinished: false });
    await vi.advanceTimersByTimeAsync(2000);
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('isReadOnlyReviewPage 识别只读批阅结果页，防止 autoRun 误跑并覆盖浮球为「未填入」', () => {
    document.body.innerHTML = `
      <div>章节测验</div><div>已完成</div><div>2.4</div>
      <div>题量: 5 满分: 100.0</div>
      <div>第1次作答 本次成绩100分</div>
      <div class="TiMu"><div class="Zy_TItle">1. 已批阅题目</div></div>
    `;
    expect(isReadOnlyReviewPage()).toBe(true);

    // 正常作答页有提交按钮，不应误判为只读结果页
    document.body.innerHTML = `
      <div>章节测验</div><div>2.4</div><div>题量: 5 满分: 100.0</div>
      <div class="TiMu"><div class="Zy_TItle">1. 待作答题目</div></div>
      <button>提交</button>
    `;
    expect(isReadOnlyReviewPage()).toBe(false);
  });

  it('视频触发 MEDIA_ERR_NETWORK 时不误判为手动暂停，并自动点击备用线路（公网2）恢复播放', async () => {
    vi.useFakeTimers();
    document.body.innerHTML = `
      <video src="/stream.mp4"></video>
      <div class="vjs-error-display vjs-modal-dialog" style="display:block">
        <ul class="ans-vjserrdisplay-opts">
          <li class="ans-vjserrdisplay-opt"><label><input type="radio" name="ans-vjserrdisplay-opt" checked disabled>公网1</label></li>
          <li class="ans-vjserrdisplay-opt"><label><input id="line2" type="radio" name="ans-vjserrdisplay-opt">公网2</label></li>
        </ul>
      </div>
    `;
    const v = document.querySelector('video')!;
    let paused = true;
    let mediaErr: MediaError | null = null;
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    vi.spyOn(v, 'paused', 'get').mockImplementation(() => paused);
    vi.spyOn(v, 'readyState', 'get').mockReturnValue(4);
    vi.spyOn(v, 'error', 'get').mockImplementation(() => mediaErr);
    const play = vi.spyOn(v, 'play').mockImplementation(async () => {
      paused = false;
    });
    const line2Click = vi.fn(() => {
      mediaErr = null;
      document.querySelector('.vjs-error-display')!.classList.add('vjs-hidden');
    });
    document.querySelector<HTMLInputElement>('#line2')!.onclick = line2Click;

    startVideoHelper();
    const cmd = msgMocks.register.mock.calls.findLast(([t]) => t === 'VIDEO_CMD')![1];
    const probe = msgMocks.register.mock.calls.findLast(([t]) => t === 'VIDEO_PROBE')![1];
    expect((await cmd({ action: 'start', mixed: true })).playing).toBe(true);

    // 模拟播放中途出现 MEDIA_ERR_NETWORK 并触发 pause + error
    mediaErr = { code: 2, message: 'PIPELINE_ERROR_READ' } as MediaError;
    paused = true;
    v.dispatchEvent(new Event('pause'));
    v.dispatchEvent(new Event('error'));
    // 绝不能被误判成用户手动暂停
    expect((await probe()).manualPaused).toBe(false);

    // 800ms 后自动点击备用线路公网2，2000ms 后自动恢复播放
    await vi.advanceTimersByTimeAsync(3200);
    expect(line2Click).toHaveBeenCalledTimes(1);
    expect(play).toHaveBeenCalledTimes(2);
    expect(paused).toBe(false);
  });

  it('同页视频+测验（非测验标题如 2其他参考）提交后卡片变绿翻为 document，不误报切换任务且自动切下一节', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('confirm', () => true);

    const cardDoc = document.implementation.createHTMLDocument('card');
    Object.defineProperty(cardDoc, 'URL', {
      value: 'https://mooc1.chaoxing.com/knowledge/cards?courseid=1&knowledgeid=61&num=1',
      configurable: true,
    });
    Object.defineProperty(cardDoc, 'readyState', { value: 'complete', configurable: true });
    cardDoc.body.innerHTML = `
      <div class="ans-cc">
        <div class="ans-attach-ct videoContainer ans-job-finished">
          <iframe class="ans-insertvideo-online"></iframe>
        </div>
        <div id="quizJob" class="ans-attach-ct">
          <iframe class="ans-insertwork-online"></iframe>
        </div>
      </div>
    `;
    document.body.innerHTML = `
      <ul class="prev_ul"><li id="dct1">1</li><li id="dct2" class="active">2其他参考</li></ul>
      <div class="posCatalog_select posCatalog_active" id="cur61"><a>6.1 总体与样本</a></div>
      <div class="posCatalog_select" id="cur62"><a>6.2 统计量</a></div>
      <iframe id="iframe"></iframe>
    `;
    const frame = document.querySelector<HTMLIFrameElement>('#iframe')!;
    Object.defineProperty(frame, 'contentDocument', { value: cardDoc, configurable: true });
    expect(taskStatus()).toBe('quiz');

    const root = document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'open' });
    root.innerHTML = ['chapter-row', 'chapter', 'mixed-note', 'v-start', 'v-stop', 'stop', 'v-next', 'start', 'current']
      .map((k) => '<button id="zd-' + k + '"></button>')
      .join('');

    const actions: string[] = [];
    msgMocks.send.mockImplementation(async (type, p) => {
      if (type === 'VIDEO_CMD') {
        actions.push('video:' + p.action);
        return { ok: true };
      }
      if (type === 'CHAPTER') {
        actions.push('quiz:' + p.action);
        if (p.action === 'submit') {
          // 模拟平台提交瞬间给测验容器加上 ans-job-finished，使 taskStatus() 从 quiz 变为 document
          cardDoc.querySelector('#quizJob')!.classList.add('ans-job-finished');
          return { status: 'wait', frame: 8, title: '总体与样本--习题', message: '已点击提交' };
        }
        if (p.action === 'result') {
          return { status: 'complete', frame: 8, title: '总体与样本--习题', message: '刷新后确认得分 100/100' };
        }
        return { status: 'ready', frame: 8, title: '总体与样本--习题', resume: { count: 4, max: 100 }, message: 'ok' };
      }
      if (type === 'CHAPTER_NEXT') {
        actions.push('next');
        document.querySelector('#cur61')!.classList.remove('posCatalog_active');
        document.querySelector('#cur62')!.classList.add('posCatalog_active');
        Object.defineProperty(cardDoc, 'URL', {
          value: 'https://mooc1.chaoxing.com/knowledge/cards?courseid=1&knowledgeid=62&num=0',
          configurable: true,
        });
        cardDoc.body.innerHTML = '<div class="ans-cc"><div class="ans-attach-ct"><iframe class="ans-insertvideo-online"></iframe></div></div>';
        return { ok: true, message: '已切换' };
      }
      return {};
    });

    bindChapter(root, () => false);
    root.querySelector<HTMLButtonElement>('#zd-chapter')!.click();
    await vi.advanceTimersByTimeAsync(7000);
    root.querySelector<HTMLButtonElement>('#zd-v-stop')!.click();

    expect(actions).toEqual([
      'video:stop',
      'quiz:probe',
      'quiz:solve',
      'quiz:submit',
      'quiz:result',
      'next',
      'video:start',
      'video:stop',
    ]);
  });

  it('「3习题讲解」等讲解视频标签与含未完成视频的卡片不会被误判为章节测验', () => {
    for (const label of ['3习题讲解', '2例题讲解', '作业讲评', '测验解析', '练习视频', '习题课']) {
      document.body.innerHTML = `<ul class="prev_ul"><li id="dct3" class="active">${label}</li></ul>`;
      expect(taskStatus(), `标签「${label}」不应判为 quiz`).toBe('unknown');
    }

    // 即使标签名叫「章节练习」，若卡片 DOM 已明确有未完成视频 iframe，也必须先按视频处理
    const cardDoc = document.implementation.createHTMLDocument('card');
    Object.defineProperty(cardDoc, 'URL', {
      value: 'https://mooc1.chaoxing.com/knowledge/cards?courseid=1&knowledgeid=63&num=2',
      configurable: true,
    });
    Object.defineProperty(cardDoc, 'readyState', { value: 'complete', configurable: true });
    cardDoc.body.innerHTML = `
      <div class="ans-cc">
        <div class="ans-attach-ct videoContainer">
          <iframe class="ans-insertvideo-online"></iframe>
        </div>
      </div>
    `;
    document.body.innerHTML = `
      <ul class="prev_ul"><li id="dct3" class="active">章节练习</li></ul>
      <iframe id="iframe"></iframe>
    `;
    const frame = document.querySelector<HTMLIFrameElement>('#iframe')!;
    Object.defineProperty(frame, 'contentDocument', { value: cardDoc, configurable: true });
    expect(taskStatus()).toBe('unknown');
  });
});
