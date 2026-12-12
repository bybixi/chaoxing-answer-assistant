// @vitest-environment happy-dom
import { describe, it, expect, beforeEach } from 'vitest';
import { fillExamChoice } from '../entrypoints/content/fill/exam';
import { parseCurrentExamQuestion } from '../entrypoints/content/parse/exam';
import { fillBlanks } from '../entrypoints/content/fill/input';

/**
 * 构建真实超星结构化题目 DOM（模拟 addChoice 点击与 #answeredView 干扰项）
 */
function mountChoiceQuestion(opts: {
  qid: string;
  type: '单选题' | '多选题' | '判断题';
  choices: { key: string; text: string; selected?: boolean }[];
  withAnsweredView?: boolean;
}) {
  const { qid, type, choices, withAnsweredView = true } = opts;
  document.body.innerHTML = `
    ${withAnsweredView ? '<input type="hidden" id="answeredView" value="0" />' : ''}
    <div class="questionLi" data="${qid}">
      <input type="hidden" id="typeName${qid}" value="${type}" />
      <input type="hidden" id="answer${qid}" value="${choices.filter((c) => c.selected).map((c) => c.key).join('')}" />
      <h3 class="mark_name"><span class="colorShallow">(${type}, 10.0 分)</span>1. 测试题目</h3>
      <div class="stem_answer">
        ${choices
          .map(
            (c) => `
          <div class="answerBg ${c.selected ? 'check_answer' : ''}" data-key="${c.key}">
            <span class="num_option ${c.selected ? 'check_answer' : ''}" data="${c.key}">${c.key}</span>
            <div class="answer_p">${c.text}</div>
          </div>`,
          )
          .join('')}
      </div>
    </div>
  `;

  const container = document.querySelector<HTMLElement>('.questionLi')!;
  const answerInput = document.getElementById(`answer${qid}`) as HTMLInputElement;
  const optionEls = Array.from(container.querySelectorAll<HTMLElement>('.answerBg'));
  optionEls.forEach((optEl) => {
    optEl.addEventListener('click', () => {
      const span = optEl.querySelector<HTMLElement>('.num_option')!;
      if (type !== '多选题') {
        optionEls.forEach((o) => {
          o.classList.remove('check_answer');
          o.querySelector('.num_option')?.classList.remove('check_answer');
        });
        optEl.classList.add('check_answer');
        span.classList.add('check_answer');
        answerInput.value = span.getAttribute('data') ?? '';
      } else {
        const next = !optEl.classList.contains('check_answer');
        optEl.classList.toggle('check_answer', next);
        span.classList.toggle('check_answer', next);
        answerInput.value = optionEls
          .filter((o) => o.classList.contains('check_answer'))
          .map((o) => o.querySelector('.num_option')?.getAttribute('data') ?? '')
          .join('');
      }
    });
  });

  // happy-dom 不实现 scrollIntoView，补一个空实现
  optionEls.forEach((el) => {
    el.scrollIntoView = () => {};
  });

  return { container, answerInput };
}

describe('fillExamChoice 真实 DOM 回归测试（P0-1）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('多选题重答：旧选 {A,C} → 目标 {B}，必须真正点掉 A 和 C 并只选中 B', async () => {
    const { container, answerInput } = mountChoiceQuestion({
      qid: '884853494',
      type: '多选题',
      choices: [
        { key: 'A', text: '选项A', selected: true },
        { key: 'B', text: '选项B', selected: false },
        { key: 'C', text: '选项C', selected: true },
        { key: 'D', text: '选项D', selected: false },
      ],
    });

    const parsed = parseCurrentExamQuestion({ qid: '884853494', index: 0 }, container)!;
    const res = await fillExamChoice(parsed, ['B']);
    expect(res.ok).toBe(true);
    expect(answerInput.value).toBe('B');
    const marked = Array.from(container.querySelectorAll('.answerBg.check_answer .num_option')).map((e) =>
      e.getAttribute('data'),
    );
    expect(marked).toEqual(['B']);
  });

  it('忽略页面上的 #answeredView 状态域干扰', async () => {
    const { container, answerInput } = mountChoiceQuestion({
      qid: '991122',
      type: '单选题',
      choices: [
        { key: 'A', text: '甲' },
        { key: 'B', text: '乙' },
      ],
      withAnsweredView: true,
    });

    const parsed = parseCurrentExamQuestion({ qid: '991122', index: 0 }, container)!;
    const res = await fillExamChoice(parsed, ['B']);
    expect(res.ok).toBe(true);
    expect(answerInput.value).toBe('B');
    expect((document.getElementById('answeredView') as HTMLInputElement).value).toBe('0');
  });

  it('填空题回填派发 blur/keyup 并通过读回校验', async () => {
    document.body.innerHTML = `
      <div class="questionLi" data="555">
        <input type="hidden" id="typeName555" value="填空题" />
        <h3 class="mark_name"><span class="colorShallow">(填空题, 5.0 分)</span>1. 填空</h3>
        <input type="text" id="blank1" />
        <input type="text" id="blank2" />
      </div>
    `;
    const container = document.querySelector<HTMLElement>('.questionLi')!;
    const inputs = Array.from(container.querySelectorAll<HTMLInputElement>('input[type=text]'));
    const blurred = [false, false];
    inputs.forEach((inp, idx) => {
      // happy-dom 中 offsetParent 默认可能是 null，显式模拟可见元素
      Object.defineProperty(inp, 'offsetParent', { get: () => document.body });
      inp.scrollIntoView = () => {};
      inp.addEventListener('blur', () => {
        blurred[idx] = true;
      });
    });

    const parsed = parseCurrentExamQuestion({ qid: '555', index: 0 }, container)!;
    const res = await fillBlanks(parsed, ['第一空', '第二空']);
    expect(res.ok).toBe(true);
    expect(inputs[0].value).toBe('第一空');
    expect(inputs[1].value).toBe('第二空');
    expect(blurred).toEqual([true, true]);
  });
});
