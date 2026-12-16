const ANSWER_KEYS = [
  'selections',
  'selected', 'selection', 'option',
  'answer',
  'choice',
  'blanks',
  'fills',
  'answers',
  'essay',
  'text',
  'answerText',
  'verdict',
];

function tryParseObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function hasKnownAnswerKey(obj: Record<string, unknown>): boolean {
  return ANSWER_KEYS.some((k) => k in obj);
}

/**
 * 使用平衡花括号扫描所有顶层 `{...}` 候选片段（跳过 JSON 字符串字面量内部的括号与转义字符）。
 */
function scanBalancedObjects(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      if (depth > 0) inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}') {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start !== -1) {
          out.push(text.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return out;
}

/**
 * 健壮地从模型输出中提取答案 JSON 对象：
 * 正文和 JSON 代码块按原文顺序独立扫描，以最后一个含答案字段的对象为准。
 */
export function extractJson(text: string): Record<string, unknown> | null {
  if (!text) return null;

  const direct = tryParseObject(text);
  if (direct) return direct;
  const candidates: string[] = [];
  let offset = 0;
  const fenceRe = /```([a-zA-Z0-9_-]*)\s*([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  while ((m = fenceRe.exec(text)) !== null) {
    candidates.push(...scanBalancedObjects(text.slice(offset, m.index)));
    if (!m[1] || /^jsonc?$/i.test(m[1])) candidates.push(...scanBalancedObjects(m[2]));
    offset = fenceRe.lastIndex;
  }

  candidates.push(...scanBalancedObjects(text.slice(offset)));
  let fallbackObj: Record<string, unknown> | null = null;
  for (let i = candidates.length - 1; i >= 0; i--) {
    const obj = tryParseObject(candidates[i]);
    if (!obj) continue;
    if (hasKnownAnswerKey(obj)) return obj;
    if (!fallbackObj) fallbackObj = obj;
  }

  return fallbackObj;
}
