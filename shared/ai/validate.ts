import type { Answer, Question } from '../types/question';

export interface ValidateResult {
  ok: boolean;
  reason?: string;
}

const ok: ValidateResult = { ok: true };
const no = (reason: string): ValidateResult => ({ ok: false, reason });

/**
 * 本地答案校验（设计文档 §5.6 第二道关，最关键）。
 *
 * 规则：答案的形状必须与题型、选项集合、空位数严格吻合。
 * 这是「尽量不要打错」的主要防线 —— 格式都不对的答案绝不允许回填。
 */
export function validateAnswer(q: Question, a: Answer | null): ValidateResult {
  if (!a) return no('答案为空');
  if (a.questionId !== q.id) return no('答案与题目不匹配');

  switch (q.type) {
    case 'single': {
      if (!Array.isArray(a.selections) || a.selections.length !== 1)
        return no('单选题必须且只能选一个选项');
      if (!q.options.some((o) => o.key === a.selections![0]))
        return no(`选项 ${a.selections[0]} 不在本题的选项列表中`);
      return ok;
    }

    case 'multiple': {
      if (!Array.isArray(a.selections) || a.selections.length === 0)
        return no('多选题至少要选一个选项');
      const bad = a.selections.filter((k) => !q.options.some((o) => o.key === k));
      if (bad.length > 0) return no(`选项 ${bad.join(',')} 不在本题的选项列表中`);
      return ok;
    }

    case 'judge': {
      if (!Array.isArray(a.selections) || a.selections.length !== 1)
        return no('判断题必须且只能选一个（对/错）');
      if (!q.options.some((o) => o.key === a.selections![0]))
        return no('判断题答案只能是「对」或「错」');
      return ok;
    }

    case 'blank': {
      const n = q.blankCount > 0 ? q.blankCount : 1;
      if (!Array.isArray(a.blanks) || a.blanks.length !== n)
        return no(`本题有 ${n} 个空，你给出了 ${a.blanks?.length ?? 0} 个答案`);
      if (a.blanks.some((b) => typeof b !== 'string' || !b.trim())) return no('存在空的填空项');
      return ok;
    }

    case 'short': {
      if (typeof a.essay !== 'string' || a.essay.trim().length < 2) return no('简答题答案过短或为空');
      return ok;
    }

    default:
      return no('未知题型，无法校验');
  }
}

/**
 * 判断两份答案是否等价（用于复核结论比照）。
 * - 单选/多选/判断：按去重排序后的选项集合比对（顺序无关）
 * - 填空题：严格按空位顺序逐空比对（顺序敏感，不可排序！）
 * - 简答题：去空白后比对
 */
export function isSameAnswer(a: Answer, b: Answer, type: Question['type']): boolean {
  const normSet = (arr?: string[]) =>
    [...new Set((arr ?? []).map((s) => String(s).trim().toLowerCase()))].sort().join('|');
  const normSeq = (arr?: string[]) =>
    (arr ?? []).map((s) => String(s).trim());

  switch (type) {
    case 'single':
    case 'multiple':
    case 'judge':
      return normSet(a.selections) === normSet(b.selections);
    case 'blank': {
      const la = normSeq(a.blanks);
      const lb = normSeq(b.blanks);
      return la.length === lb.length && la.every((v, i) => v === lb[i]);
    }
    case 'short':
      return (a.essay ?? '').replace(/\s+/g, '') === (b.essay ?? '').replace(/\s+/g, '');
    default:
      return false;
  }
}

function cleanChoiceToken(raw: string): string {
  const t = raw.trim().normalize('NFKC');
  // 去掉模型偶尔顺手带出的 "A." / "A、" / "A)" 后缀
  const letter = t.match(/^([A-Za-z])\s*[.、．:：)]?$/);
  if (letter) return letter[1].toUpperCase();
  return t;
}

/**
 * 把模型输出的宽松 JSON 规范化成 Answer。
 * 兼容常见畸形：answers/blanks/essay 字段名漂移、selections 给成字符串或合写字母、
 * 判断题给「正确/错误/√/×」、单空填空不误拆逗号等。
 */
export function normalizeAnswer(
  raw: Record<string, unknown>,
  q: Question,
): Answer {
  const answer: Answer = { questionId: q.id };

  // 缺省 0.5（而不是 1）：模型没给把握度时按"半信半疑"处理，
  // 让 settings.minConfidence 这道关仍然能拦住它 —— 与"宁空不错"一致。
  const score = raw.confidence ?? raw.score;
  const conf = typeof score === 'number' || (typeof score === 'string' && score.trim())
    ? Number(score) : 0.5;
  answer.confidence = Number.isFinite(conf) ? Math.min(1, Math.max(0, conf)) : 0.5;

  // 若模型把答案统一放进 `answer` 字段，按题型分流
  const selRaw =
    raw.selections ??
    raw.selected ??
    raw.choice ??
    (q.type === 'single' || q.type === 'multiple' || q.type === 'judge' ? raw.answer ?? raw.answers ?? raw.selection ?? raw.option : undefined);

  if (typeof selRaw === 'string' && selRaw.trim()) {
    answer.selections = [cleanChoiceToken(selRaw)];
  } else if (q.type === 'judge' && typeof selRaw === 'boolean') {
    answer.selections = [String(selRaw)];
  } else if (Array.isArray(selRaw) && selRaw.every(s =>
    typeof s === 'string' || typeof s === 'number' || (q.type === 'judge' && typeof s === 'boolean'))) {
    answer.selections = selRaw
      .map((s) => cleanChoiceToken(String(s ?? '')))
      .filter((s) => s.length > 0);
  }

  // 多选题兼容：模型把多个单字母合并写成 "AC" / "A,C" / "A C"
  if (q.type === 'multiple' && answer.selections?.length === 1) {
    const only = answer.selections[0];
    const allSingleLetters =
      q.options.length > 0 && q.options.every((o) => /^[A-Za-z]$/.test(o.key));
    if (allSingleLetters) {
      if (/^[A-Za-z]{2,}$/.test(only)) {
        answer.selections = [...only.toUpperCase()];
      } else if (/^[A-Za-z](?:[\s,，、;；]+[A-Za-z])+$/.test(only)) {
        answer.selections = only
          .split(/[\s,，、;；]+/)
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean);
      }
    }
  }

  // 选择题去重（保持原序）
  if (
    (q.type === 'single' || q.type === 'multiple') &&
    answer.selections &&
    answer.selections.length > 0
  ) {
    answer.selections = [...new Set(answer.selections)];
  }

  const blanksRaw =
    raw.blanks ?? raw.fills ?? raw.answers ?? (q.type === 'blank' ? raw.answer : undefined);
  const expectedBlankCount = q.blankCount > 0 ? q.blankCount : 1;
  if (Array.isArray(blanksRaw)) {
    answer.blanks = blanksRaw.map((b) =>
      typeof b === 'string' || typeof b === 'number' ? String(b).trim() : '');
  } else if (typeof blanksRaw === 'number' && Number.isFinite(blanksRaw)) {
    answer.blanks = [String(blanksRaw)];
  } else if (typeof blanksRaw === 'string' && blanksRaw.trim()) {
    if (expectedBlankCount <= 1) {
      // 单空题：绝不按逗号拆分（否则 "3,000" / "a, b" 会被误拆成多空）
      answer.blanks = [blanksRaw.trim()];
    } else {
      const parts = blanksRaw.split(/[,，;；]/).map((s) => s.trim());
      answer.blanks = parts.length === expectedBlankCount ? parts : [blanksRaw.trim()];
    }
  }

  const essayRaw =
    raw.essay ?? raw.text ?? raw.answerText ?? (q.type === 'short' ? raw.answer : undefined);
  if (typeof essayRaw === 'string') answer.essay = essayRaw;

  // 判断题归一化：把「正确/错误/√/×/T/F/true/false」统一成 对/错
  if (q.type === 'judge' && answer.selections?.length === 1) {
    const s = answer.selections[0];
    if (/^(对|正确|√|✓|T|true|是|Y|yes)$/i.test(s)) {
      answer.selections = ['对'];
    } else if (/^(错|错误|×|✗|x|F|false|否|N|no)$/i.test(s)) {
      answer.selections = ['错'];
    } else if (/^[AB]$/i.test(s)) {
      // 考试页已将页面字母转换为语义键，按实际展示顺序解释字母。
      const key = q.options[s.toUpperCase() === 'A' ? 0 : 1]?.key;
      if (key === '对' || key === '错') {
        answer.selections = [key];
        return answer;
      }
      const optA = q.options.find((o) => /^A$/i.test(o.key));
      const optB = q.options.find((o) => /^B$/i.test(o.key));
      const swapped =
        (optA && /^(错|错误|×)/.test(optA.text)) ||
        (optB && /^(对|正确|√)/.test(optB.text));
      if (swapped) {
        answer.selections = /^A$/i.test(s) ? ['错'] : ['对'];
      } else {
        answer.selections = /^A$/i.test(s) ? ['对'] : ['错'];
      }
    }
  }

  return answer;
}
