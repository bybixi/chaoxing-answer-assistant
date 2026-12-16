// @vitest-environment happy-dom
import {afterEach, expect, it, vi} from 'vitest';
import {chapterKey, findNextChapterTarget, getCurrentChapterTitle} from '../entrypoints/content/chapterDom';
import {advanceChapter, taskStatus} from '../entrypoints/content/chapterNav';

vi.mock('../shared/messaging', () => ({onMessage:vi.fn()}));
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
});

it('行内 cur 标记不能吞掉标题、当前状态或零任务角标', () => {
  document.body.innerHTML = `
    <div class="posCatalog_select posCatalog_active"><i id="cur1"></i><a>当前</a></div>
    <div class="posCatalog_select"><i id="cur2"></i><a>空节</a><span class="jobUnfinishCount">0</span></div>
    <div class="posCatalog_select"><i id="cur3"></i><a>继续</a></div>`;
  expect(getCurrentChapterTitle()).toBe('当前');
  expect(findNextChapterTarget()?.label).toBe('继续');
});

it('内容框的章节 ID 优先于滞留在前一节的高亮，不回跳', () => {
  document.body.innerHTML = `
    <div id="cur1" class="active"><a>旧</a></div>
    <div id="cur2"><a>上一节</a></div>
    <div id="cur3"><a>当前</a></div>
    <div id="cur4"><a>继续</a></div>`;
  const frame = document.createElement('div');
  document.body.append(frame);
  Object.defineProperty(frame, 'src', {value:'/cards?knowledgeId=3'});
  frame.id = 'iframe';
  expect(getCurrentChapterTitle()).toBe('当前');
  expect(findNextChapterTarget()?.label).toBe('继续');
});

it('旧版标题链接标记当前项，跳过独立零角标、行级完成标记和锁定容器', () => {
  document.body.innerHTML = `
    <div class="cells"><h4><a aria-current="page">当前</a></h4></div>
    <div class="cells"><a>空节</a><span class="orange01">0</span></div>
    <div class="cells icon_Completed"><a>完成</a></div>
    <div class="locked"><div class="cells"><a>锁定</a></div></div>
    <div class="cells"><a>继续</a></div>`;
  expect(findNextChapterTarget()?.label).toBe('继续');
});

it('无 ID 同名章节仍有独立的上下文', () => {
  document.body.innerHTML = '<div class="cells active"><a>测验</a></div><div class="cells"><a>测验</a></div>';
  const key = chapterKey();
  document.querySelectorAll('.cells').forEach(el => el.classList.toggle('active'));
  expect(chapterKey()).not.toBe(key);
});

it('多任务选中状态未就绪时不跨节', () => {
  document.body.innerHTML = `
    <ul class="prev_ul"><li>一</li><li>二</li></ul>
    <div id="cur1" class="active"><a>当前</a></div><div id="cur2"><a>下一节</a></div>`;
  expect(findNextChapterTarget()).toBeNull();
});

it('标题和文字重复的课件仍可识别', () => {
  document.body.innerHTML = '<ul class="prev_ul"><li class="active" title="课件">课件</li></ul>';
  expect(taskStatus()).toBe('document');
});

function setupTabs() {
  vi.useFakeTimers();
  document.body.innerHTML = `
    <ul class="prev_ul"><li class="active">视频</li><li>视频</li><li>视频</li></ul>
    <div id="iframe"></div>`;
  const frame = document.querySelector('#iframe')!;
  let src = '/cards?knowledgeid=1&num=0';
  Object.defineProperty(frame, 'src', {get:()=>src});
  const tabs = [...document.querySelectorAll('li')];
  const select = (index:number) => tabs.forEach((el,i)=>el.classList.toggle('active', i===index));
  return {select, next:tabs[1], change:(url:string)=>{src=url}};
}

it('高亮切换、内容未变时不能报成功，且只点击一次', async () => {
  const {next,select} = setupTabs();
  const click = vi.fn(()=>select(1));
  next.onclick = click;
  const result = advanceChapter();
  await vi.advanceTimersByTimeAsync(8200);
  expect((await result).ok).toBe(false);
  expect(click).toHaveBeenCalledTimes(1);
});

it('同名任务等待内容切换，忽略临时空白页', async () => {
  const {next,select,change} = setupTabs();
  next.onclick = () => { select(1); change('about:blank'); };
  const done = vi.fn();
  const result = advanceChapter().then(done);
  await vi.advanceTimersByTimeAsync(600);
  expect(done).not.toHaveBeenCalled();
  change('/cards?knowledgeid=1&num=1');
  await vi.advanceTimersByTimeAsync(400);
  await result;
  expect(done).toHaveBeenCalledWith(expect.objectContaining({ok:true}));
});

it('内容变化但选中了另一同名任务时不报成功', async () => {
  const {next,select,change} = setupTabs();
  next.onclick = () => { select(2); change('/cards?knowledgeid=1&num=2'); };
  const result = advanceChapter();
  await vi.advanceTimersByTimeAsync(8200);
  expect((await result).ok).toBe(false);
});

it('已写入新地址但仍显示原文档时继续等待', async () => {
  const {next,select,change} = setupTabs();
  let page = {URL:'/cards?knowledgeid=1&num=0', readyState:'complete'};
  Object.defineProperty(document.querySelector('#iframe'), 'contentDocument', {get:()=>page});
  next.onclick = () => { select(1); change('/cards?knowledgeid=1&num=1'); };
  const done = vi.fn();
  const result = advanceChapter().then(done);
  await vi.advanceTimersByTimeAsync(600);
  expect(done).not.toHaveBeenCalled();
  page = {URL:'/cards?knowledgeid=1&num=1', readyState:'complete'};
  await vi.advanceTimersByTimeAsync(400);
  await result;
  expect(done).toHaveBeenCalledWith(expect.objectContaining({ok:true}));
});

it('无内容框时支持目录整体重绘，分组 ID 不能充当每一节的 ID', async () => {
  vi.useFakeTimers();
  const draw = (index:number) => {
    document.body.innerHTML = '<section id="cur100">' + [0,1].map(i =>
      `<div class="cells ${i===index?'currents':''}"><a>同名</a></div>`).join('') + '</section>';
  };
  draw(0);
  const old = chapterKey();
  document.querySelectorAll('a')[1].onclick = () => draw(1);
  const result = advanceChapter();
  await vi.advanceTimersByTimeAsync(400);
  expect((await result).ok).toBe(true);
  expect(chapterKey()).not.toBe(old);
});

it('多个章节标记冲突时不猜测前一节或点击下一节按钮', () => {
  document.body.innerHTML = `
    <div class="cells currents"><a>第一节</a></div>
    <div class="cells currents"><a>第二节</a></div>
    <button id="prevNextFocusNext">下一节</button>`;
  expect(findNextChapterTarget()).toBeNull();
});

it('角标标题为零、显式未完成计数为零时均不应进入', () => {
  document.body.innerHTML = `
    <div id="cur1" class="active"><a>当前</a></div>
    <div id="cur2"><a>空</a><i class="orangeNew" title="0"></i></div>
    <div id="cur3"><a>已完成</a><i class="catalog_points_er">2</i><i class="jobUnfinishCount">0</i></div>
    <div id="cur4"><a>继续</a></div>`;
  expect(findNextChapterTarget()?.label).toBe('继续');
});
