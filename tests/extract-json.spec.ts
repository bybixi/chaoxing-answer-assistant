import { describe, it, expect } from 'vitest';
import { extractJson } from '../shared/ai/extractJson';

describe('extractJson 健壮提取', () => {
  it('直接提取标准 JSON', () => {
    expect(extractJson('{"reasoning":"1+1=2","type":"single","selections":["B"],"confidence":0.95}')).toEqual({
      reasoning: '1+1=2',
      type: 'single',
      selections: ['B'],
      confidence: 0.95,
    });
  });

  it('忽略前置非 JSON 代码块（如 python），提取后面的答案 JSON', () => {
    const raw = `先用代码验算：
\`\`\`python
print({1, 2})
\`\`\`
最终结论如下：
\`\`\`json
{"reasoning":"计算得2","type":"single","selections":["B"],"confidence":0.92}
\`\`\``;
    expect(extractJson(raw)).toEqual({
      reasoning: '计算得2',
      type: 'single',
      selections: ['B'],
      confidence: 0.92,
    });
  });

  it('正文含 LaTeX / 集合花括号与多段对象时仍能正确提取最后的答案 JSON', () => {
    const raw = `思考过程：集合 $A=\\{x|x>0\\}$，公式 $\\frac{1}{2}$。
初步猜测 {"draft":"A"} 后来推翻：
{"reasoning":"修正后选C","type":"single","selections":["C"],"confidence":0.88}`;
    expect(extractJson(raw)).toEqual({
      reasoning: '修正后选C',
      type: 'single',
      selections: ['C'],
      confidence: 0.88,
    });
  });

  it('正确跳过 JSON 字符串字面量内部的转义引号与花括号', () => {
    const raw = `{"reasoning":"注意题目中的\\"{干扰}\\"符号","type":"judge","selections":["对"],"confidence":0.9}`;
    expect(extractJson(raw)).toEqual({
      reasoning: '注意题目中的"{干扰}"符号',
      type: 'judge',
      selections: ['对'],
      confidence: 0.9,
    });
  });

  it('无合法 JSON 时返回 null', () => {
    expect(extractJson('只有纯文本，没有花括号')).toBeNull();
    expect(extractJson('{invalid json}')).toBeNull();
  });
});
