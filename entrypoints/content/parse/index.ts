import type { ParsedQuestion, Question, QuestionOption, QuestionType } from '../../../shared/types/question';
import { SELECTORS, TYPE_PREFIX } from './selectors';

/**
 * 旧版整卷解析：DOM → 纯数据 Question[]（设计文档 §4.1 第②步）。
 * DOM 元素只留在本地 ParsedQuestion 里，**绝不**放进消息。
 */

const TYPE_KEYS: QuestionType[] = ['single', 'multiple', 'judge', 'blank', 'short'];

function detectType(text: string): QuestionType {
  for (let i = 0; i < TYPE_PREFIX.length; i++) {
    if (TYPE_PREFIX[i].test(text)) return TYPE_KEYS[i];
  }
  return 'unknown';
}

function detectTypeFromInputs(el: HTMLElement, optionEls: HTMLElement[]): QuestionType {
  const checkboxes = el.querySelectorAll('input[type=checkbox]').length;
  if (checkboxes > 0) return 'multiple';
  const texts = el.querySelectorAll(SELECTORS.blankInput).length;
  if (texts > 0) return 'blank';
  if (
    el.querySelector('textarea') ||
    el.querySelector('div.edui-editor') ||
    el.querySelector('iframe[id^="ueditor"], iframe[id^="editor"]')
  ) {
    return 'short';
  }
  const radios = el.querySelectorAll('input[type=radio]').length;
  if (radios === 2) {
    const optsText = optionEls.map((o) => o.textContent ?? '').join(' ');
    if (/(对|错|正确|错误|√|×)/.test(optsText)) return 'judge';
    return 'single';
  }
  if (radios > 0) return 'single';
  return 'unknown';
}

/** 稳定题目 id：同一道题在多次解析中必须得到同一个 id（题干内容哈希）。 */
function stableId(stem: string, idx: number): string {
  let h = 5381;
  const s = stem.slice(0, 120);
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return `q${idx}_${(h >>> 0).toString(36)}`;
}

function cleanText(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function extractImages(el: HTMLElement): string[] {
  const urls: string[] = [];
  el.querySelectorAll('img').forEach((img) => {
    const src = img.getAttribute('src') ?? img.getAttribute('data-original') ?? '';
    if (src.startsWith('http') || src.startsWith('//') || src.startsWith('data:image')) {
      urls.push(src.startsWith('//') ? `https:${src}` : src);
    }
  });
  return [...new Set(urls)];
}

/** 从选项文本前缀里抠出选项字母（A. / A、 / A： 等） */
function parseOptionKey(text: string): { key: string; text: string } | null {
  const m = text.match(/^\s*([A-Za-z])\s*[.、．:：)]\s*([\s\S]*)$/);
  if (m) return { key: m[1].toUpperCase(), text: cleanText(m[2]) };
  if (/^(对|正确|√)$/.test(text)) return { key: '对', text };
  if (/^(错|错误|×)$/.test(text)) return { key: '错', text };
  return null;
}

export function parseAllQuestions(): ParsedQuestion[] {
  const items = Array.from(
    document.querySelectorAll<HTMLElement>(SELECTORS.questionItem),
  );
  const parsed: ParsedQuestion[] = [];

  items.forEach((el, idx) => {
    const stemEl = el.querySelector<HTMLElement>(SELECTORS.stemBlock);
    const rawTypeText = stemEl?.textContent ?? '';
    const optionEls = Array.from(el.querySelectorAll<HTMLElement>(SELECTORS.optionItem));

    let type = detectType(rawTypeText);
    if (type === 'unknown') type = detectTypeFromInputs(el, optionEls);

    const stem = cleanText(stemEl?.textContent ?? el.textContent?.slice(0, 500) ?? '');

    // ── 选项（单次遍历同时构建 optionInputs 与 options，避免跳过无 input 的 li 时下标错位） ──
    const optionInputs: ParsedQuestion['optionInputs'] = [];
    const options: QuestionOption[] = [];
    optionEls.forEach((li) => {
      const input = li.querySelector<HTMLInputElement>(SELECTORS.optionInput);
      if (!input) return;
      const textEl = li.querySelector<HTMLElement>(SELECTORS.optionText);
      const rawText = cleanText(textEl?.textContent ?? li.textContent ?? '');
      const kv = parseOptionKey(rawText);
      const key = kv?.key ?? String.fromCharCode(65 + optionInputs.length);
      const labelEl = (li.querySelector('label') as HTMLElement | null) ?? li;

      optionInputs.push({
        key,
        pageKey: key,
        input,
        label: labelEl,
      });
      options.push({
        key,
        text: kv?.text ?? rawText,
        imgUrls: extractImages(li),
      });
    });

    // ── 填空 ──
    const blankInputs = Array.from(
      el.querySelectorAll<HTMLInputElement>(SELECTORS.blankInput),
    );

    // ── UEditor（简答题）──
    let editorId: string | null = null;
    const edEl = el.querySelector<HTMLElement>(SELECTORS.editor);
    if (edEl?.id) editorId = edEl.id;
    if (!editorId) {
      const iframe = el.querySelector<HTMLIFrameElement>('iframe[id^="ueditor"], iframe[id^="editor"]');
      if (iframe?.id) editorId = iframe.id;
    }

    // 题干图片仅从 stemEl 抽取，避免把选项里的图片重复算进题干
    const stemImgs = stemEl ? extractImages(stemEl) : [];

    const question: Question = {
      id: stableId(stem, idx),
      index: idx + 1,
      type,
      stem,
      imgUrls: stemImgs,
      options,
      blankCount: blankInputs.length,
    };

    parsed.push({ data: question, element: el, optionInputs, blankInputs, editorId, answerInput: null });
  });

  return parsed;
}
