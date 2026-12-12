// @vitest-environment happy-dom
import { describe, it, expect, beforeEach } from 'vitest';
import { parseAllQuestions } from '../entrypoints/content/parse';

describe('parseAllQuestions 旧版解析器 DOM 回归测试', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('存在无 input 的辅助 li 时，选项正文不发生下标错位且选项图片不重复进题干', () => {
    document.body.innerHTML = `
      <div class="TiMu">
        <div class="Zy_TItle">【单选题】1. 下面哪个函数图像正确？<img src="https://img.example/stem.png" /></div>
        <ul>
          <li class="hint-row">请选择最符合的一项</li>
          <li><input type="radio" name="q1" /><span>A. 图像甲<img src="https://img.example/optA.png" /></span></li>
          <li><input type="radio" name="q1" /><span>B. 图像乙<img src="https://img.example/optB.png" /></span></li>
        </ul>
      </div>
    `;

    const list = parseAllQuestions();
    expect(list).toHaveLength(1);
    const q = list[0].data;
    expect(q.type).toBe('single');
    expect(q.imgUrls).toEqual(['https://img.example/stem.png']);
    expect(q.options).toEqual([
      { key: 'A', text: '图像甲', imgUrls: ['https://img.example/optA.png'] },
      { key: 'B', text: '图像乙', imgUrls: ['https://img.example/optB.png'] },
    ]);
  });

  it('包含 textarea 时能正确推断为简答题', () => {
    document.body.innerHTML = `
      <div class="TiMu">
        <div class="Zy_TItle">1. 请简述牛顿第一定律。</div>
        <textarea></textarea>
      </div>
    `;
    const list = parseAllQuestions();
    expect(list[0].data.type).toBe('short');
  });
});
