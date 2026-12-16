import { extractImages } from './images';
/**
 * 新版考试页（exam-ans / reVersionTestStartNew）与新版结构化作业页的解析器。
 */

import type {
  ParsedQuestion,
  Question,
  QuestionOption,
  QuestionType,
} from '../../../shared/types/question';
import { SELECTORS } from './selectors';

export interface ExamQuestionRef {
  qid: string;
  /** 答题卡中的序号（从 0 开始），也是 getTheQuestionByStart 的入参 */
  index: number;
}

export function isExamPage(): boolean {
  return /exam-ans|reVersionTest/i.test(location.href);
}

/** 从答题卡枚举全部题目 ID（按卷面顺序去重） */
export function listQuestionRefs(): ExamQuestionRef[] {
  const refs: ExamQuestionRef[] = [];
  const seen = new Set<string>();
  document.querySelectorAll<HTMLElement>('li[data-asq]').forEach((li) => {
    const qid = li.getAttribute('data-asq') ?? '';
    if (!qid || seen.has(qid)) return;
    seen.add(qid);
    refs.push({ qid, index: refs.length });
  });
  return refs;
}

/** 直接按 DOM 解析"当前显示的这一题"（单题模式用，自己算答题卡位置） */
export function parseCurrentExamQuestionFromDom(): {
  parsed: ParsedQuestion;
  paperIndex: number;
} | null {
  const el = document.querySelector<HTMLElement>(SELECTORS.examQuestionItem);
  if (!el || !el.querySelector('.mark_name')) return null;
  const qid = el.getAttribute('data') ?? '';
  const lis = Array.from(document.querySelectorAll<HTMLElement>('li[data-asq]'));
  const idx = lis.findIndex((li) => li.classList.contains('current'));
  const paperIndex = idx >= 0 ? idx : 0;
  const parsed = parseCurrentExamQuestion({ qid, index: paperIndex }, el);
  return parsed ? { parsed, paperIndex } : null;
}

/**
 * 是否为新版「结构化」答题页 —— 用于**选择解析器与回填器**。
 * 只判断 DOM 约定，不判断"逐题还是整卷"。
 */
export function isExamStylePage(): boolean {
  return !!document.querySelector(
    '.questionLi .mark_name, .TiMu .Zy_TItle ~ .stem_answer [onclick*="addChoice"], .singleQuesId .TiMu .Zy_ulTop li .num_option[data], .singleQuesId .TiMu .Zy_ulTop li .num_option_dx[data], .singleQuesId .TiMu .Zy_ulBottom li .num_option[data]',
  );
}

/**
 * 枚举页面上所有可能的题目容器（parseAllExamQuestions 与 detectPageShape 共用同一口径）。
 */
function collectQuestionContainers(): HTMLElement[] {
  const set = new Set<HTMLElement>();
  document
    .querySelectorAll<HTMLElement>(
      `${SELECTORS.examQuestionItem}, .questionLi, ${SELECTORS.questionItem}`,
    )
    .forEach((el) => set.add(el));

  const valid = [...set].filter(
    (el) =>
      el.querySelector('.mark_name') !== null ||
      el.querySelector(SELECTORS.examOptionItem) !== null ||
      el.querySelector('[onclick*="addChoice"]') !== null ||
      el.querySelector('.num_option[data], .num_option_dx[data]') !== null ||
      el.querySelector('input[type=radio], input[type=checkbox], input[type=text]') !== null,
  );

  // ★ 剔除「包裹型容器」：内部还含其它候选容器的元素只是外层包装，不是单题。
  return valid.filter((el) => !valid.some((other) => other !== el && el.contains(other)));
}

/** 解析页面上**所有**题目容器（整卷浏览/预览页：题目一次性全铺在同一页） */
export function parseAllExamQuestions(): ParsedQuestion[] {
  const els = collectQuestionContainers();
  const seenQid = new Set<string>();
  const out: ParsedQuestion[] = [];
  els.forEach((el, i) => {
    const parsed = parseCurrentExamQuestion(
      { qid: el.getAttribute('data') ?? `idx${i}`, index: i },
      el,
    );
    if (!parsed) return;
    if (seenQid.has(parsed.data.id)) return;
    seenQid.add(parsed.data.id);
    parsed.data.index = out.length + 1;
    out.push(parsed);
  });
  return out;
}

/** 侧栏/答题卡里声明的题目总数（用来和实际解析到的数量比对，发现"漏题"） */
export function countDeclaredQuestions(): number {
  const ids = new Set<string>();
  document
    .querySelectorAll<HTMLElement>('li[data-asq], .topicNumber_list li')
    .forEach((li) => {
      const key = li.getAttribute('data-asq') ?? li.textContent?.trim() ?? '';
      if (key) ids.add(key);
    });
  return ids.size;
}

/**
 * 页面形态判定 + 诊断信息。
 */
export function detectPageShape(): { mode: 'paged' | 'whole'; total: number; diag: string } {
  const containers = collectQuestionContainers().length;
  const cardItems = document.querySelectorAll('li[data-asq]').length;
  const hasNextBtn = !!document.querySelector(
    '.nextDiv a, [onclick*="getTheNextQuestion"]',
  );
  const diag = `容器 ${containers} / 答题卡 ${cardItems} / 下一题按钮 ${hasNextBtn ? '有' : '无'}`;

  if (cardItems > 0) {
    return { mode: 'paged', total: Math.max(cardItems, containers), diag };
  }
  return { mode: 'whole', total: containers, diag };
}

const TYPE_MAP: Record<string, QuestionType> = {
  单选题: 'single',
  多选题: 'multiple',
  判断题: 'judge',
  填空题: 'blank',
  简答题: 'short',
  名词解释: 'short',
  论述题: 'short',
  计算题: 'short',
};

/**
 * 题型判定（三重来源，逐级兜底）：
 *  1. 题干上的题型徽标 / 分组标题
 *  2. 隐藏域 #typeName<qid>
 *  3. 结构推断（注意只在选项区检查"对/错"，绝不扫描题干文本）
 */
function resolveType(
  el: HTMLElement,
  qid: string,
  badgeText: string,
  optEls: HTMLElement[],
): QuestionType {
  const fromBadge = matchTypeText(badgeText);
  if (fromBadge) return fromBadge;

  if (qid) {
    const escaped = `typeName${CSS.escape(qid)}`;
    const hidden =
      (
        el.querySelector<HTMLInputElement>(`#${escaped}`) ??
        (document.getElementById(`typeName${qid}`) as HTMLInputElement | null)
      )?.value ?? '';
    if (TYPE_MAP[hidden]) return TYPE_MAP[hidden];
  }

  // 结构推断
  if (el.querySelector('input[type=checkbox]')) return 'multiple';
  const visibleTextInputs = Array.from(
    el.querySelectorAll<HTMLInputElement>('input[type=text]'),
  ).filter((i) => !i.id.startsWith('answer') && i.offsetParent !== null);
  if (visibleTextInputs.length > 0) return 'blank';
  if (el.querySelector('textarea') || el.querySelector('iframe[id^="ueditor"]')) return 'short';

  const optCount = optEls.length;
  if (optCount === 2) {
    const optsText = optEls.map((o) => o.textContent ?? '').join(' ');
    if (/(对|错|正确|错误|√|×)/.test(optsText)) return 'judge';
  }
  if (optCount >= 2) return 'single';
  return 'unknown';
}

export function matchTypeText(text: string): QuestionType | null {
  if (/多\s*选/.test(text)) return 'multiple';
  if (/判\s*断/.test(text)) return 'judge';
  if (/填\s*空/.test(text)) return 'blank';
  if (/简\s*答|名词解释|论述|计算题/.test(text)) return 'short';
  if (/单\s*选/.test(text)) return 'single';
  return null;
}



/**
 * 定位某道题的答案隐藏域（排除 #answeredView 状态标志）。
 */
export function isAnswerFieldId(id: string): boolean {
  return /^answer[0-9A-Za-z_]*\d/.test(id);
}

function findAnswerInput(el: HTMLElement, qid: string): HTMLInputElement | null {
  if (qid) {
    const exact =
      el.querySelector<HTMLInputElement>(`input[id="${CSS.escape(`answer${qid}`)}"]`) ??
      (document.getElementById(`answer${qid}`) as HTMLInputElement | null);
    if (exact && isAnswerFieldId(exact.id)) return exact;
  }
  return (
    [...el.querySelectorAll<HTMLInputElement>('input')].find((i) =>
      isAnswerFieldId(i.id),
    ) ?? null
  );
}

/** 从选项节点抽取纯选项文本（若无 .answer_p，移除选项字母徽标后再读文本，避免把纯图选项的 "A" 当成文字） */
function extractOptionText(optEl: HTMLElement): string {
  const pText = (optEl.querySelector(SELECTORS.examOptionText)?.textContent ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (pText) return pText;

  const clone = optEl.cloneNode(true) as HTMLElement;
  clone.querySelectorAll('.num_option, .num_option_dx').forEach((n) => n.remove());
  return (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
}

export function parseCurrentExamQuestion(
  ref: ExamQuestionRef,
  el: HTMLElement,
): ParsedQuestion | null {
  const seedAnswer = findAnswerInput(el, '');
  // Chapter TiMu.data is the question type (all single choices share "0").
  const chapter = el.matches('.TiMu') && el.closest('.singleQuesId');
  let qid = chapter
    ? (el.querySelector<HTMLInputElement>('input[id^="answer"]:not([id^="answertype"])')?.id.match(/^answer(\d+)$/)?.[1]
      ?? chapter.id.match(/^question(\d+)$/)?.[1] ?? '')
    : el.getAttribute('data') ?? '';
  if (!qid && seedAnswer?.id) qid = seedAnswer.id.replace(/^answer/, '');
  if (!qid) qid = `idx${ref.index}`;
  const answerInput = findAnswerInput(el, qid);

  // 题干：.mark_name 去掉题号前缀；题型徽标先读出来再删
  let stem = '';
  let badgeTextRef = '';
  const stemEl = el.querySelector(SELECTORS.examStem + ', .Zy_TItle');
  if (stemEl) {
    let badgeText = stemEl.querySelector(SELECTORS.examStemTypeBadge)?.textContent ?? '';
    if (!badgeText) {
      const tit =
        el.querySelector('.type_tit') ??
        el.previousElementSibling?.querySelector('.type_tit') ??
        null;
      badgeText = tit?.textContent ?? '';
    }
    badgeTextRef = badgeText || stemEl.textContent?.match(/【[^】]+题】/)?.[0] || '';

    const clone = stemEl.cloneNode(true) as HTMLElement;
    clone.querySelectorAll(SELECTORS.examStemTypeBadge).forEach((s) => s.remove());
    stem = (clone.textContent ?? '')
      .replace(/^\s*\d+\s*[.、．]?\s*/, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  if (!stem) {
    stem = (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  }

  // 先提取选项节点，便于 resolveType 仅检查选项区而不是整个题干
  let optEls = Array.from(el.querySelectorAll<HTMLElement>(chapter ? '.Zy_ulTop > li, .Zy_ulBottom > li' : SELECTORS.examOptionItem));
  if (chapter) optEls = optEls.filter(row => row.querySelector('.num_option[data],.num_option_dx[data]'));
  if (optEls.length === 0) {
    optEls = Array.from(el.querySelectorAll<HTMLElement>('[onclick*="addChoice"]'));
  }

  if (!optEls.length) {
    optEls = Array.from(el.querySelectorAll<HTMLElement>('.stem_answer li, .stem_answer .answerItem'))
      .filter(row => row.querySelector('.num_option, .num_option_dx, .answer_p'));
  }
  const type = resolveType(el, qid, badgeTextRef, optEls);

  const optionInputs: ParsedQuestion['optionInputs'] = [];
  const options: QuestionOption[] = [];
  optEls.forEach((optEl, i) => {
    const keySpan = optEl.querySelector<HTMLElement>(SELECTORS.examOptionKey + ', .num_option, .num_option_dx') ?? optEl;
    const keyText = (keySpan.textContent ?? '').trim();
    let pageKey = (keySpan.getAttribute('data') ?? '').trim();
    if (!pageKey && /^[A-Za-z]$/.test(keyText)) pageKey = keyText.toUpperCase();
    if (!pageKey && /^(对|错|正确|错误|√|×)$/.test(keyText)) pageKey = keyText;
    if (!pageKey) pageKey = String.fromCharCode(65 + i);

    const text = extractOptionText(optEl);

    // 判断题协议键映射：优先按文本语义判定，仅当文本无法区分时回退 pageKey（避免 A.错 被错标为 对）
    let key = pageKey;
    if (type === 'judge') {
      if (/^(对|正确|√|✓|true)$/i.test(text) || /^(对|正确|√|✓)$/i.test(keyText)) key = '对';
      else if (/^(错|错误|×|✗|false)$/i.test(text) || /^(错|错误|×|✗)$/i.test(keyText)) key = '错';
      else if (/^(对|正确|√|✓|A|true)$/i.test(pageKey)) key = '对';
      else if (/^(错|错误|×|✗|B|false)$/i.test(pageKey)) key = '错';
    }

    optionInputs.push({ key, pageKey, input: keySpan, label: optEl });
    options.push({ key, text, imgUrls: extractImages(optEl) });
  });

  // 填空：可见的文本输入框（排除隐藏的 answer/system 域）
  const blankInputs =
    type === 'blank'
      ? Array.from(el.querySelectorAll<HTMLInputElement>(SELECTORS.examBlankInput)).filter(
          (inp) =>
            !inp.id.startsWith('answer') &&
            !inp.name.startsWith('answer') &&
            inp.offsetParent !== null,
        )
      : [];

  // 简答：UEditor 的 iframe id
  let editorId: string | null = null;
  if (type === 'short') {
    const iframe = el.querySelector<HTMLIFrameElement>(SELECTORS.examEditorIframe);
    if (iframe) editorId = iframe.id;
  }

  const question: Question = {
    id: qid,
    index: ref.index + 1,
    type,
    stem,
    imgUrls: extractImages((stemEl as HTMLElement) ?? el),
    options,
    blankCount: type === 'blank' ? Math.max(1, blankInputs.length) : 0,
  };

  return { data: question, element: el, optionInputs, blankInputs, editorId, answerInput };
}
