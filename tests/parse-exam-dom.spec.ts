// @vitest-environment happy-dom
import { describe, it, expect, beforeEach } from 'vitest';
import { parseCurrentExamQuestion } from '../entrypoints/content/parse/exam';

describe('parseCurrentExamQuestion DOM 边界测试', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('判断题选项顺序为 A. 错 / B. 对 时，协议 key 按文本正确映射而非按 A/B 死映射', () => {
    document.body.innerHTML = `
      <div class="questionLi" data="1001">
        <input type="hidden" id="typeName1001" value="判断题" />
        <h3 class="mark_name"><span class="colorShallow">(判断题, 5.0 分)</span>1. 地球是方的。</h3>
        <div class="stem_answer">
          <div class="answerBg"><span class="num_option" data="A">A</span><div class="answer_p">错</div></div>
          <div class="answerBg"><span class="num_option" data="B">B</span><div class="answer_p">对</div></div>
        </div>
      </div>
    `;
    const el = document.querySelector<HTMLElement>('.questionLi')!;
    const parsed = parseCurrentExamQuestion({ qid: '1001', index: 0 }, el)!;
    expect(parsed.data.type).toBe('judge');
    expect(parsed.data.options.map((o) => o.key)).toEqual(['错', '对']);
    expect(parsed.optionInputs[0]).toMatchObject({ key: '错', pageKey: 'A' });
    expect(parsed.optionInputs[1]).toMatchObject({ key: '对', pageKey: 'B' });
  });

  it('纯图片选项（无 .answer_p 文字）不会把选项字母 "A" 当成选项正文', () => {
    document.body.innerHTML = `
      <div class="questionLi" data="1002">
        <input type="hidden" id="typeName1002" value="单选题" />
        <h3 class="mark_name"><span class="colorShallow">(单选题, 5.0 分)</span>1. 求积分结果</h3>
        <div class="stem_answer">
          <div class="answerBg"><span class="num_option" data="A">A</span><img src="https://img.example/a.png" /></div>
          <div class="answerBg"><span class="num_option" data="B">B</span><img src="https://img.example/b.png" /></div>
        </div>
      </div>
    `;
    const el = document.querySelector<HTMLElement>('.questionLi')!;
    const parsed = parseCurrentExamQuestion({ qid: '1002', index: 0 }, el)!;
    expect(parsed.data.options[0].text).toBe('');
    expect(parsed.data.options[0].imgUrls).toEqual(['https://img.example/a.png']);
    expect(parsed.data.options[1].text).toBe('');
  });

  it('2 选项单选题题干包含"对/错"字样，无徽标时不会误判成判断题', () => {
    document.body.innerHTML = `
      <div class="questionLi" data="1003">
        <h3 class="mark_name">1. 以下哪句话表述绝对正确或错误？</h3>
        <div class="stem_answer">
          <div class="answerBg"><span class="num_option" data="A">A</span><div class="answer_p">选项一</div></div>
          <div class="answerBg"><span class="num_option" data="B">B</span><div class="answer_p">选项二</div></div>
        </div>
      </div>
    `;
    const el = document.querySelector<HTMLElement>('.questionLi')!;
    const parsed = parseCurrentExamQuestion({ qid: '1003', index: 0 }, el)!;
    expect(parsed.data.type).toBe('single');
  });
});
