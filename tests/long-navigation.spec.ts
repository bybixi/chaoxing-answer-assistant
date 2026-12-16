// @vitest-environment happy-dom
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {chapterKey, findNextChapterTarget, getCurrentChapterTitle} from '../entrypoints/content/chapterDom';
import {advanceChapter, taskStatus} from '../entrypoints/content/chapterNav';

vi.mock('../shared/messaging', () => ({onMessage:vi.fn()}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', () => { throw Error('Unexpected network request'); });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

// A plain element has no browsing context and cannot fetch a URL.
function card(src:string) {
  const el = document.body.appendChild(document.createElement('div'));
  return Object.assign(el, {id:'iframe', src, contentDocument:null as Document|null});
}

function tabs() {
  document.body.innerHTML = '<ul class="prev_ul"><li class="active">视频</li><li>章节测试</li></ul>';
  const [first, next] = document.querySelectorAll('li');
  const frame = card('/cards?knowledgeid=8&num=0');
  const click = vi.fn(() => {
    first.className = '';
    next.className = 'active';
    frame.src = 'about:blank';
  });
  next.onclick = click;
  return {frame, click};
}

it('连续切换 6 节，每节 3 个同名任务，目录高亮滞后且标签重绘时仍按顺序单击', async () => {
  document.body.innerHTML = '<ul class="prev_ul"></ul>' +
    Array.from({length:6},(_,i)=>`<div id="cur${i+1}"><a>同名</a></div>`).join('');
  document.querySelector('#cur1')!.className = 'posCatalog_active';
  const frame = card('');
  const clicks:string[] = [];
  function show(section:number, num:number) {
    frame.src = `/cards?knowledgeid=${section}&num=${num}`;
    document.querySelector('ul')!.innerHTML = [1,2,3].map(i=>`<li id="dct${i}">视频</li>`).join('');
    document.querySelectorAll('li').forEach((el,i) => {
      el.onclick = () => { clicks.push(`${section}.${i}`); show(section,i); };
    });
  }
  document.querySelectorAll('a').forEach((el,i) => {
    el.onclick = () => { clicks.push(`${i+1}.0`); show(i+1,0); };
  });
  show(1,0);
  const keys = new Set([chapterKey()]);
  for (let i=1; i<18; i++) {
    const result = advanceChapter();
    await vi.advanceTimersByTimeAsync(400);
    expect((await result).ok).toBe(true);
    expect(clicks).toHaveLength(i);
    expect(clicks.at(-1)).toBe(`${1+Math.floor(i/3)}.${i%3}`);
    keys.add(chapterKey());
  }
  expect(keys.size).toBe(18);
  expect(findNextChapterTarget()).toBeNull();
});

it('状态标题、章名角标、地址中时间戳和锚点变化不重置任务标识', () => {
  document.body.innerHTML = '<div class="cells currents"><a>第一节 (1)</a></div><ul class="prev_ul"><li class="active" title="章节测试">章节测试</li></ul>';
  const url = vi.spyOn(document,'URL','get').mockReturnValue('https://local.invalid/study?courseId=15&t=1');
  const key = chapterKey();
  document.querySelector('a')!.textContent = '第一节 (0)';
  document.querySelector('li')!.title = '章节测试（已完成）';
  url.mockReturnValue('https://local.invalid/study?t=2&courseId=15#result');
  expect(chapterKey()).toBe(key);
  url.mockReturnValue('https://local.invalid/study?courseId=16');
  expect(chapterKey()).not.toBe(key);
});

it('匿名标签仅改成提交状态时仍是同一任务', () => {
  document.body.innerHTML = '<ul class="prev_ul"><li class="active">章节测验</li></ul>';
  const key = chapterKey();
  document.querySelector('li')!.textContent = '已提交';
  expect(chapterKey()).toBe(key);
});

it('无目录无标签时按内容框区分章节和任务，忽略刷新参数', () => {
  const frame = card('/cards?knowledgeId=8&num=0');
  const key = chapterKey();
  frame.src += '&t=1';
  expect(chapterKey()).toBe(key);
  frame.src = '/cards?knowledgeId=8&num=1';
  const second = chapterKey();
  expect(second).not.toBe(key);
  frame.src = '/cards?knowledgeId=9&num=1';
  expect(chapterKey()).not.toBe(second);
});

it('同一内容框内部导航后，已加载文档优先于滞留的 src', async () => {
  document.body.innerHTML = '<div id="cur8"><a>旧</a></div><div id="cur9"><a>新</a></div>';
  const frame = card('/cards?knowledgeid=8');
  const loaded = (id:number) => ({URL:'/cards?knowledgeid='+id, readyState:'complete'} as Document);
  frame.contentDocument = loaded(8);
  document.querySelector<HTMLAnchorElement>('#cur9 a')!.onclick = () => { frame.contentDocument = loaded(9); };
  const result = advanceChapter();
  await vi.advanceTimersByTimeAsync(8200);
  expect((await result).ok).toBe(true);
  expect(getCurrentChapterTitle()).toBe('新');
});

it.each(['0&t=123','2'])('高亮指向第二项但内容仍为 num=%s，不能误报', async num => {
  const {frame,click} = tabs();
  const result = advanceChapter();
  frame.src = '/cards?knowledgeid=8&num='+num;
  await vi.advanceTimersByTimeAsync(8200);
  expect((await result).ok).toBe(false);
  expect(click).toHaveBeenCalledTimes(1);
});

it('单次点击后空白持续 10 秒，等待目标任务加载', async () => {
  const {frame,click} = tabs();
  const done = vi.fn();
  const result = advanceChapter().then(done);
  await vi.advanceTimersByTimeAsync(10000);
  expect(done).not.toHaveBeenCalled();
  frame.src = '/cards?knowledgeid=8&num=1';
  await vi.advanceTimersByTimeAsync(400);
  await result;
  expect(done).toHaveBeenCalledWith(expect.objectContaining({ok:true}));
  expect(click).toHaveBeenCalledTimes(1);
});

it.each([true,false])('空白页验证优先且总等待有上限，验证=%s', async gate => {
  const {click} = tabs();
  const result = advanceChapter();
  if (gate) document.body.insertAdjacentHTML('beforeend','<div role="dialog">人脸识别</div>');
  await vi.advanceTimersByTimeAsync(gate ? 400 : 30000);
  const reply = await result;
  expect(reply.ok).toBe(false);
  if (gate) expect(reply.message).toContain('验证');
  expect(click).toHaveBeenCalledTimes(1);
});

const quiz = '<div class="ans-job"><span class="ans-job-title">章节测试</span></div>';
it('隐藏容器内的测验不能触发联动', () => {
  document.body.innerHTML = '<section style="display:none">'+quiz+'</section>';
  expect(taskStatus()).toBe('unknown');
});

it('无标签时识别唯一待做测验，忽略已完成和隐藏任务', () => {
  document.body.innerHTML = quiz + '<div class="ans-job ans-job-finished"><span class="ans-job-title">视频</span></div>';
  expect(taskStatus()).toBe('quiz');
  document.querySelector<HTMLElement>('.ans-job')!.hidden = true;
  expect(taskStatus()).toBe('unknown');
});

it('同源内容框内的无标签测验可识别，验证优先', () => {
  const frame = card('/cards?knowledgeid=8');
  const inner = document.implementation.createHTMLDocument();
  Object.defineProperties(inner, {URL:{value:frame.src},readyState:{value:'complete'}});
  inner.body.innerHTML = quiz;
  frame.contentDocument = inner;
  expect(taskStatus()).toBe('quiz');
  inner.body.insertAdjacentHTML('beforeend','<div role="dialog">人脸识别</div>');
  expect(taskStatus()).toBe('verification');
});

it('选中测验但卡片仍为空白时不把旧任务交给联动', () => {
  const {frame,click} = tabs();
  click();
  expect(taskStatus()).toBe('unknown');
  frame.src = '/cards?knowledgeid=8&num=1';
  expect(taskStatus()).toBe('quiz');
});

it.each(['<ul class="prev_ul"><li class="active">视频</li></ul>',quiz,'<div class="ans-job"><span class="ans-job-title">视频</span></div>'])(
  '有选中视频或多个待做任务时不推断为测验 %s', html => {
    document.body.innerHTML = html + quiz;
    expect(taskStatus()).toBe('unknown');
  });

it('兼容 video-smoke 中无章节参数的播放器地址和保留在末项的标签', async () => {
  document.body.innerHTML = '<ul class="prev_ul"><li id="dct1" class="active">视频1</li><li id="dct2">视频2</li></ul>' +
    '<div id="cur1" class="posCatalog_active"><a>第一章</a></div><div id="cur2"><a>空</a><i class="catalog_points_yi">0</i></div><div id="cur3"><a>第二章</a></div>';
  const frame = card('/ananas/modules/video/?1');
  document.querySelector<HTMLElement>('#dct2')!.onclick = () => {
    document.querySelector('#dct1')!.className = '';
    document.querySelector('#dct2')!.className = 'active';
    frame.src = '/ananas/modules/video/?2';
  };
  document.querySelector<HTMLElement>('#cur3')!.onclick = () => {
    document.querySelector('#cur1')!.className = '';
    document.querySelector('#cur3')!.className = 'posCatalog_active';
    frame.src = '/ananas/modules/video/?3';
  };
  for (const title of ['视频2','第二章']) {
    const result = advanceChapter();
    await vi.advanceTimersByTimeAsync(400);
    expect(await result).toMatchObject({ok:true,chapterTitle:title});
  }
  expect(findNextChapterTarget()).toBeNull();
});
