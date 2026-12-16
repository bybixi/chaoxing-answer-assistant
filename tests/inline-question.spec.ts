// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readInlineQuestion } from '../entrypoints/content/inlineQuestion';

beforeEach(() => {
  vi.stubGlobal('fetch', () => { throw Error('Unexpected network request'); });
});
afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function player(html: string, doc = document) {
  doc.body.innerHTML = '<div class="video-js"><video></video>' + html + '</div>';
  return doc.querySelector('video')!;
}

const multi = `
  <section class="ans-videoquiz" style="background:#111">
    <h3>多选题</h3>
    <p>下列哪些是水果？</p>
    <ul>
      <li><input type="checkbox"><span>A、苹果</span></li>
      <li><input type="checkbox">B、白菜</li>
      <li><input type="checkbox">C、梨</li>
      <li><input type="checkbox">D、香蕉</li>
    </ul>
    <button disabled>提 交</button>
  </section>`;
const single = `
  <h4>【单选题】下列哪项是颜色？</h4>
  <label><input type="radio" name="opt">A. 红色</label>
  <label><input type="radio" name="opt">B. 圆形</label>
  <input type="submit" value="提交答案">`;

it('深色多选遮罩保留原节点和禁用提交按钮，读取不触发交互', () => {
  const video = player(multi);
  const click = vi.spyOn(HTMLElement.prototype,'click');
  const before = document.body.innerHTML;
  const result = readInlineQuestion(video)!;
  expect(result.root).toBe(document.querySelector('.ans-videoquiz'));
  expect(result.submit).toBe(document.querySelector('button'));
  expect(result.question).toEqual({
    id:expect.any(String),index:1,type:'multiple',stem:'下列哪些是水果？',imgUrls:[],blankCount:0,
    options:['苹果','白菜','梨','香蕉'].map((text,i)=>({key:'ABCD'[i],text,imgUrls:[]})),
  });
  expect(result.question.id).toBeTruthy();
  expect(structuredClone(result.question)).toEqual(result.question);
  expect(result.choices.map(c=>c.key)).toEqual(['A','B','C','D']);
  result.choices.forEach(({input},i)=>expect(input).toBe(document.querySelectorAll('input')[i]));
  expect(click).not.toHaveBeenCalled();
  expect(document.body.innerHTML).toBe(before);
  expect(document.querySelector(':checked')).toBeNull();
});

it('勾选、提交启用和重绘不改变题目标识，换选项或题干会改变', () => {
  const video = player(multi);
  const {question,choices,submit} = readInlineQuestion(video)!;
  choices[2].input.checked = true;
  choices[2].input.parentElement!.classList.add('selected');
  submit.removeAttribute('disabled');
  expect(readInlineQuestion(video)?.question).toEqual(question);
  expect(choices[2].input.checked).toBe(true);
  expect(readInlineQuestion(player(multi))?.question.id).toBe(question.id);
  for (const changed of [multi.replace('苹果','西瓜'),multi.replace('水果','蔬菜')]) {
    const other = readInlineQuestion(player(changed));
    expect(other).not.toBeNull();
    expect(other!.question.id).not.toBe(question.id);
  }
});

it.each(['class="vjs-overlay"','class="vjs-quiz"','class="video-quiz"','role="dialog"'])(
  '支持嵌套 label、同行题干和 input 提交 %s', attrs => {
    const video = player(`<section ${attrs}>${single}</section>`);
    const result = readInlineQuestion(video)!;
    expect(result.root).toBe(document.querySelector('section'));
    expect(result.question).toMatchObject({
      type:'single',stem:'下列哪项是颜色？',options:[{key:'A',text:'红色'},{key:'B',text:'圆形'}],
    });
    expect(result.submit).toBe(document.querySelector('[type=submit]'));
  });

it('判断题按语义映射反序选项，兼容 for 标签和不可见的原生控件', () => {
  const video = player(`<div class="vjs-overlay"><div class="vjs-quiz">
    <strong>判断题</strong><div>圆有三个角。</div>
    <input type="radio" id="no" style="display:none"><label for="no">A、错误</label>
    <input type="radio" id="yes"><label for="yes">B、正确</label>
    <a role="button" aria-disabled="true">提交</a>
  </div></div>`);
  const result = readInlineQuestion(video)!;
  expect(result.root).toBe(document.querySelector('.vjs-quiz'));
  expect(result.question).toMatchObject({type:'judge',stem:'圆有三个角。',options:[{key:'错'},{key:'对'}]});
  expect(result.choices.map(c=>[c.key,c.input.id])).toEqual([['错','no'],['对','yes']]);
});

it('直接位于 video-js 的题目支持无字母标签、非按钮提交及播放器控件隔离', () => {
  const video = player(`<div class="vjs-control-bar">播放 00:05</div><h3>单选题</h3>
    <div>哪一个是偶数？</div>
    <label><input type="radio">三</label><label><input type="radio">四</label>
    <div class="submit">提交</div>`);
  const result = readInlineQuestion(video)!;
  expect(result.question.stem).toBe('哪一个是偶数？');
  expect(result.choices.map(c=>c.key)).toEqual(['A','B']);
  expect(result.submit).toBe(document.querySelector('.submit'));
});

it('仅在传入视频的文档内查找同级遮罩，不取父页面的题', () => {
  player(multi);
  const doc = document.implementation.createHTMLDocument();
  const video = player('',doc);
  doc.body.insertAdjacentHTML('beforeend',`<div class="video-quiz">${single}</div>`);
  expect(readInlineQuestion(video)?.question.type).toBe('single');
  doc.querySelector('.video-quiz')!.remove();
  expect(readInlineQuestion(video)).toBeNull();
});

it('同文档两个播放器不串题，不猜测外部弹框归属', () => {
  const first = player('');
  document.body.insertAdjacentHTML('beforeend',`<div class="video-js"><video></video>${multi}</div><div role="dialog">${single}</div>`);
  expect(readInlineQuestion(first)).toBeNull();
  expect(readInlineQuestion(document.querySelectorAll('video')[1])?.question.type).toBe('multiple');
});

it('没有 video-js 容器的多个视频不能共用同一个外部弹框', () => {
  document.body.innerHTML = '<video></video><video></video>' + multi;
  for (const video of document.querySelectorAll('video')) {
    expect(readInlineQuestion(video) === null).toBe(true);
  }
});

it('提交包装层和按钮同名时只返回实际按钮', () => {
  const video = player(multi.replace('<button disabled>提 交</button>',
    '<div class="submit-area"><button class="submit" disabled>提交</button></div>'));
  expect(readInlineQuestion(video)?.submit === document.querySelector('button')).toBe(true);
});

it('带空格的字母序号不混入选项，顺序变化仍使用标签键', () => {
  const video = player(multi.replace('A、苹果','B 、 苹果').replace('B、白菜','A 、 白菜'));
  expect(readInlineQuestion(video)?.question.options.slice(0,2)).toMatchObject([
    {key:'B',text:'苹果'},{key:'A',text:'白菜'},
  ]);
});

it('忽略隐藏旧题，装饰性外层不能重复匹配', () => {
  const video = player(`<div class="vjs-overlay"><div style="display:none">${multi}</div><div class="video-quiz">${single}</div></div>`);
  expect(readInlineQuestion(video)?.question.type).toBe('single');
});

it.each([
  ['无遮罩',''],
  ['普通设置对话框','<div role="dialog">字幕设置<label><input type="radio">开启</label><label><input type="radio">关闭</label><button>提交</button></div>'],
  ['已隐藏题目',`<div aria-hidden="true">${multi}</div>`],
  ['无题干',multi.replace('下列哪些是水果？','')],
  ['无提交',multi.replace('提 交','取消')],
  ['多个可见题',multi+multi],
  ['重复选项键',multi.replace('B、','A、')],
  ['混合输入类型',multi.replace('checkbox','radio')],
])('%s 时返回 null', (_,html) => {
  expect(readInlineQuestion(player(html))).toBeNull();
});
