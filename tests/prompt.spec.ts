import { describe, it, expect } from 'vitest';
import { buildReviewPrompt, buildSystemPrompt, buildUserPrompt } from '../shared/ai/prompt';
import type { Question } from '../shared/types/question';

describe('内置提示词质量检查', () => {
  it('system prompt 要求 reasoning 置首且所有 5 类题型示例都包含 confidence', () => {
    const sys = buildSystemPrompt();
    expect(sys).toContain('"reasoning"');
    const types = ['"type":"single"', '"type":"multiple"', '"type":"judge"', '"type":"blank"', '"type":"short"'];
    for (const t of types) {
      const line = sys.split('\n').find((l) => l.includes(t));
      expect(line, `缺少题型示例 ${t}`).toBeTruthy();
      expect(line, `${t} 示例必须显式包含 confidence`).toContain('"confidence"');
      expect(line!.indexOf('"reasoning"')).toBeLessThan(line!.indexOf(t));
    }
  });

  it('pure image option 提示明确指向对应选项附图', () => {
    const q: Question = {
      id: 'q_img',
      index: 1,
      type: 'single',
      stem: '下列哪个图形正确？',
      imgUrls: [],
      options: [
        { key: 'A', text: '', imgUrls: ['https://img.example/a.png'] },
        { key: 'B', text: '', imgUrls: ['https://img.example/b.png'] },
      ],
      blankCount: 0,
    };
    const prompt = buildUserPrompt(q);
    expect(prompt).toContain('A. （无文字，见附图：选项A的图片）');
    expect(prompt).toContain('B. （无文字，见附图：选项B的图片）');
  });

  it('review prompt 强制先独立重解再对比 verdict', () => {
    const q: Question = {
      id: 'q1',
      index: 1,
      type: 'single',
      stem: '测试',
      imgUrls: [],
      options: [
        { key: 'A', text: '1', imgUrls: [] },
        { key: 'B', text: '2', imgUrls: [] },
      ],
      blankCount: 0,
    };
    const rp = buildReviewPrompt(q, { questionId: 'q1', selections: ['A'], confidence: 0.4 });
    expect(rp).toContain('完全忽略候选答案');
    expect(rp).toContain('"reasoning"');
    expect(rp).toContain('"verdict"');
    expect(rp).toContain('"confidence"');
  });
});
