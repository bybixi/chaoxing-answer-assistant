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
  'type',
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
 *  1. 扫描所有 fenced 代码块（从后往前优先选含答案字段的合法 JSON）；
 *  2. 退回平衡花括号扫描所有顶层对象（从后往前选最后一个含答案字段的合法对象，再兜底最后一个合法对象）。
 */
export function extractJson(text: string): Record<string, unknown> | null {
  if (!text) return null;

  // 1. fenced 代码块（优先 json 标记或包含答案字段，从后往前）
  const fencedBlocks: { lang: string; body: string }[] = [];
  const fenceRe = /```([a-zA-Z0-9_-]*)\s*([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  while ((m = fenceRe.exec(text)) !== null) {
    fencedBlocks.push({ lang: m[1].toLowerCase(), body: m[2].trim() });
  }

  let fallbackFenceObj: Record<string, unknown> | null = null;
  for (let i = fencedBlocks.length - 1; i >= 0; i--) {
    const block = fencedBlocks[i];
    if (block.lang && block.lang !== 'json' && block.lang !== 'jsonc') continue;
    const direct = tryParseObject(block.body);
    if (direct) {
      if (hasKnownAnswerKey(direct)) return direct;
      if (!fallbackFenceObj) fallbackFenceObj = direct;
      continue;
    }
    const inner = scanBalancedObjects(block.body);
    for (let j = inner.length - 1; j >= 0; j--) {
      const obj = tryParseObject(inner[j]);
      if (obj) {
        if (hasKnownAnswerKey(obj)) return obj;
        if (!fallbackFenceObj) fallbackFenceObj = obj;
      }
    }
  }
  if (fallbackFenceObj) return fallbackFenceObj;

  // 2. 全文平衡花括号扫描（避开代码块前置示例或 LaTeX 花括号污染）
  const candidates = scanBalancedObjects(text);
  let fallbackObj: Record<string, unknown> | null = null;
  for (let i = candidates.length - 1; i >= 0; i--) {
    const obj = tryParseObject(candidates[i]);
    if (!obj) continue;
    if (hasKnownAnswerKey(obj)) return obj;
    if (!fallbackObj) fallbackObj = obj;
  }

  return fallbackObj;
}
