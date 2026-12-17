import { afterEach, expect, it, vi } from 'vitest';
import { solveQuestion, testConnection } from '../shared/ai/client';
import { extractJson } from '../shared/ai/extractJson';
import { buildUserPrompt } from '../shared/ai/prompt';
import { isSameAnswer, normalizeAnswer, validateAnswer } from '../shared/ai/validate';
import { DEFAULT_SETTINGS } from '../shared/types/settings';
import type { Question } from '../shared/types/question';

vi.mock('../shared/storage', () => ({
  getSettings: async () => ({
    ...DEFAULT_SETTINGS, apiKey: 'test', apiBase: 'https://example.invalid',
    model: 'test', visionModel: 'vision-test', retries: 0, validateRetries: 1,
  }),
}));
const option = (key: string, text = key) => ({ key, text, imgUrls: [] });
const q: Question = {
  id: '1', index: 1, stem: '题干', type: 'single', imgUrls: [],
  options: [option('A'), option('B')], blankCount: 0,
};
const reply = (content: string, reasoning_content = '', finish_reason = 'stop') =>
  Response.json({ choices: [{ message: { content, reasoning_content }, finish_reason }] });
const answer = (key: string) => JSON.stringify({ selections: [key], confidence: 0.9 });
function mockResponses(...responses: Response[]) {
  const fetch = vi.fn(async () => responses.shift()!);
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
afterEach(() => { vi.unstubAllGlobals(); });

it('测试连接不会将已保存的密钥带到新地址，同一端点仍能测试', async () => {
  const fetch = mockResponses(reply('OK'));
  const apiBase = 'https://other.invalid';
  expect((await testConnection({apiBase})).ok).toBe(false);
  expect((await testConnection({apiBase,apiKey:'test'})).ok).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
  expect((await testConnection({apiBase:'https://example.invalid/v1'})).ok).toBe(true);
  expect(fetch).toHaveBeenCalledOnce();
});

it('最终正文答案优先于前置代码块示例，尾部 type 元数据不算答案', () => {
  const text = '```json\n' + answer('A') + '\n```\n最终 ' + answer('B') + '\n{"type":"meta"}';
  expect(extractJson(text)?.selections).toEqual(['B']);
});

it('判断题的协议键已按页面顺序排列，A 指向第一项', () => {
  const judge = { ...q, type: 'judge' as const, options: [option('错'), option('对')] };
  expect(normalizeAnswer({ answer: 'A' }, judge).selections).toEqual(['错']);
  expect(normalizeAnswer({ answer: false }, judge).selections).toEqual(['错']);
});

it('旧版判断题把语义答案映射回可点击的字母键', async () => {
  mockResponses(reply(answer('对')));
  const result = await solveQuestion({ ...q, type: 'judge', options: [option('A', '错'), option('B', '对')] });
  expect(result.answer?.selections).toEqual(['B']);
});

it('填空拒绝对象、保留数字零，默认空位与校验一致', () => {
  const blank = { ...q, type: 'blank' as const, options: [] };
  expect(validateAnswer(blank, normalizeAnswer({ blanks: [{}] }, blank)).ok).toBe(false);
  expect(normalizeAnswer({ answer: 0 }, blank).blanks).toEqual(['0']);
  expect(buildUserPrompt(blank)).toContain('空位数量：1');
  expect(isSameAnswer({ questionId: '1', blanks: ['m'] }, { questionId: '1', blanks: ['M'] }, 'blank')).toBe(false);
});

it('不能以布尔置信度或嵌套数组绕过校验', () => {
  expect(normalizeAnswer({ confidence: true }, q).confidence).toBe(0.5);
  expect(validateAnswer(q, normalizeAnswer({ selections: [['A']] }, q)).ok).toBe(false);
});

it.each(['length', 'stop'])('未完成或只有推理草稿时重新求解 %s', async (reason) => {
  const fetch = mockResponses(reply(reason === 'length' ? answer('A') : '', answer('A'), reason), reply(answer('B')));
  expect((await solveQuestion(q)).answer?.selections).toEqual(['B']);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('非参数兼容错误不轮询思考风格', async () => {
  const fetch = mockResponses(new Response('context_length_exceeded', { status: 400 }));
  expect((await solveQuestion(q)).reason).toContain('400');
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('参数不兼容仍可切换风格，复核结论容忍空白', async () => {
  mockResponses(new Response('unsupported parameter: reasoning_effort', { status: 422 }),
    reply('{"answer":"A","confidence":0.2}'), reply('{"verdict":" Correct ","answer":"A","confidence":0.9}'));
  expect((await solveQuestion(q)).answer?.selections).toEqual(['A']);
});

it('理科多公式题（9 张小图）不再触发旧 6 张上限留空，且超 24 张或超 12 MB 时仍安全拦截', async () => {
  const tiny = 'data:image/png;base64,iVBORw0KGgo=';
  const mathQ: Question = {
    id: 'm7',
    index: 7,
    type: 'single',
    stem: '分布律 [图1] [图2] [图3]',
    imgUrls: [tiny, tiny + '1', tiny + '2'],
    options: [
      { key: 'A', text: 'P(Z=0)=[图1], P(Z=1)=[图2]', imgUrls: [tiny + 'a1', tiny + 'a2'] },
      { key: 'C', text: 'P(Z=0)=[图1], P(Z=1)=[图2]', imgUrls: [tiny + 'c1', tiny + 'c2'] },
      { key: 'D', text: 'P(Z=0)=[图1], P(Z=1)=[图2]', imgUrls: [tiny + 'd1', tiny + 'd2'] },
    ],
    blankCount: 0,
  };
  const fetch = mockResponses(reply(answer('C')));
  const ok = await solveQuestion(mathQ);
  expect(ok.answer?.selections).toEqual(['C']);
  expect(fetch).toHaveBeenCalledTimes(1);
  const body = JSON.parse(String(((fetch.mock.calls[0] as unknown[])[1] as RequestInit).body));
  expect(body.model).toBe('vision-test');
  const userContent = body.messages[1].content;
  expect(userContent[0].text).toContain('题干图片[图1]');
  expect(userContent[0].text).toContain('选项C的图片[图2]');

  // 超过 24 张时仍安全留空
  const tooMany: Question = {
    ...q,
    imgUrls: Array.from({ length: 25 }, (_, i) => `${tiny}${i}`),
  };
  const rejectedCount = await solveQuestion(tooMany);
  expect(rejectedCount.answer).toBeNull();
  expect(rejectedCount.reason).toContain('超过上限 24');

  // 总图片体积超过 12 MB 时安全留空
  const huge = 'data:image/png;base64,' + 'A'.repeat(17 * 1024 * 1024);
  const rejectedSize = await solveQuestion({ ...q, imgUrls: [huge] });
  expect(rejectedSize.answer).toBeNull();
  expect(rejectedSize.reason).toContain('超过上限 12 MB');
});
