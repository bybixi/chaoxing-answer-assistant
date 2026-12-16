import type { ParsedQuestion } from '../../../shared/types/question';
import { humanClick, tick } from './nativeEvents';
import type { FillResult } from './radio';
import { isAnswerFieldId } from '../parse/exam';

/** 是否处于"已选中"态：页面自己的 addChoice 会给选中项加 check_answer / check_answer_dx 类 */
function isMarked(el: HTMLElement): boolean {
  if (el.classList.contains('check_answer') || el.classList.contains('check_answer_dx')) return true;
  return !!el.querySelector('.check_answer, .check_answer_dx');
}

/**
 * 计算点击计划：把页面的当前选择**对齐**到目标选择。
 *
 * 为什么必须有这一步：页面 addChoice 是 **toggle**（再点一次会取消）。
 * 必须先取消不在目标内的、再选中目标内未选的。
 *
 * 抽成纯函数是为了可单测（见 tests/fill-exam-plan.spec.ts）。
 */
export function planChoiceClicks(
  currentKeys: string[],
  targetKeys: string[],
): { toClickOff: string[]; toClickOn: string[] } {
  const cur = new Set(currentKeys.map((k) => k.toUpperCase()));
  const tgt = new Set(targetKeys.map((k) => k.toUpperCase()));
  return {
    toClickOff: [...cur].filter((k) => !tgt.has(k)),
    toClickOn: [...tgt].filter((k) => !cur.has(k)),
  };
}

/**
 * 新版考试页 / 结构化作业页的选择题回填。
 *
 * 重要修复：必须把**所有选项**（不只是目标选项）收录进 optByKey，
 * 否则 planChoiceClicks 算出的 toClickOff（需要取消的多余已选项）
 * 会因为查不到元素而被静默跳过。
 */
export async function fillExamChoice(
  parsed: ParsedQuestion,
  keys: string[],
): Promise<FillResult> {
  const qid = parsed.data.id;
  if (!keys.length) return { ok: false, reason: '没有可回填的选项' };

  // 收录**全部**选项（既包含目标项，也包含可能残留需要点掉的非目标项）
  const optByKey = new Map<string, { el: HTMLElement; pageKey: string }>();
  for (const opt of parsed.optionInputs) {
    optByKey.set(opt.key.toUpperCase(), {
      el: (opt.label ?? opt.input) as HTMLElement,
      pageKey: opt.pageKey,
    });
  }

  const targetUpper: string[] = [];
  for (const key of keys) {
    const upper = key.toUpperCase();
    if (!optByKey.has(upper)) {
      return { ok: false, reason: `页面上找不到选项 ${key}` };
    }
    if (!targetUpper.includes(upper)) targetUpper.push(upper);
  }

  const readAnswer = () => {
    const byId = isAnswerFieldId(`answer${qid}`)
      ? (document.getElementById(`answer${qid}`) as HTMLInputElement | null)
      : null;
    const el = byId ?? parsed.answerInput;
    return el?.value?.trim() ?? '';
  };

  /** 当前页面上处于选中态的选项 key（协议 key，大写比较） */
  const readMarked = (): string[] =>
    parsed.optionInputs
      .filter((o) => isMarked((o.label ?? o.input) as HTMLElement))
      .map((o) => o.key.toUpperCase());

  const hasAnswerField = !!(
    (qid && isAnswerFieldId(`answer${qid}`) && document.getElementById(`answer${qid}`)) ||
    parsed.answerInput
  );

  const clickOption = async (upperKey: string) => {
    const t = optByKey.get(upperKey);
    if (!t) return;
    humanClick(t.el);
    await tick();
  };

  // 第一轮：对齐状态（先取消多余的，再补上缺的）
  const first = planChoiceClicks(readMarked(), targetUpper);
  for (const k of first.toClickOff) await clickOption(k);
  for (const k of first.toClickOn) await clickOption(k);

  const parseValueKeys = (val: string, targetPageKeys: string[]): string[] | null => {
    const v = val.toUpperCase();
    if (/[,，;\s]/.test(v)) {
      return v.split(/[,，;\s]+/).map((s) => s.trim()).filter(Boolean);
    }
    if (targetPageKeys.length > 0 && targetPageKeys.every((pk) => pk.length === 1)) {
      return [...v];
    }
    return null;
  };

  const verify = (): FillResult => {
    const value = readAnswer();
    const marked = readMarked();
    const nonTargetMarked = marked.filter((k) => !targetUpper.includes(k));

    if (value && hasAnswerField) {
      const v = value.toUpperCase();
      if (parsed.data.type !== 'multiple') {
        const pk = (optByKey.get(targetUpper[0])?.pageKey ?? '').toUpperCase();
        return v === pk
          ? { ok: true }
          : { ok: false, reason: `answer 值「${value}」与目标 ${pk} 不一致` };
      }

      const targetPageKeys = targetUpper
        .map((k) => (optByKey.get(k)?.pageKey ?? '').toUpperCase())
        .filter(Boolean);
      const actualKeys = parseValueKeys(value, targetPageKeys);

      if (actualKeys) {
        const actualSet = new Set(actualKeys);
        const targetSet = new Set(targetPageKeys);
        const missing = [...targetSet].filter((pk) => !actualSet.has(pk));
        const extraInVal = [...actualSet].filter((pk) => !targetSet.has(pk));
        if (missing.length === 0 && extraInVal.length === 0 && nonTargetMarked.length === 0) {
          return { ok: true };
        }
        if (missing.length > 0) {
          return { ok: false, reason: `answer 值「${value}」未包含 ${missing.join(',')}，可能未选上` };
        }
        return {
          ok: false,
          reason: `answer 值「${value}」包含未勾选的选项（页面残留 ${[...extraInVal, ...nonTargetMarked].join(',')}）`,
        };
      }

      const missing = targetPageKeys.filter((pk) => !v.includes(pk));
      if (missing.length === 0 && nonTargetMarked.length === 0) return { ok: true };
      return {
        ok: false,
        reason:
          missing.length > 0
            ? `answer 值「${value}」未包含 ${missing.join(',')}，可能未选上`
            : `answer 值「${value}」包含未勾选的选项（页面残留 ${nonTargetMarked.join(',')}）`,
      };
    }

    // 无答案域：以选中态为准
    if (nonTargetMarked.length > 0) {
      return { ok: false, reason: `存在非目标选项仍被选中：${nonTargetMarked.join(',')}` };
    }
    const allMarked = targetUpper.every((k) => marked.includes(k));
    if (allMarked) return { ok: true };
    return {
      ok: false,
      reason: hasAnswerField
        ? `点击后 #answer${qid} 仍为空（合成点击未生效）`
        : '点击后选项未变为选中态（页面可能不允许在此模式作答）',
    };
  };

  let result = verify();
  if (result.ok) return result;

  // 第二轮：按最新选中态再对齐一次，然后重验
  const second = planChoiceClicks(readMarked(), targetUpper);
  for (const k of second.toClickOff) await clickOption(k);
  for (const k of second.toClickOn) await clickOption(k);

  result = verify();
  return result;
}
