import type { ParsedQuestion } from '../../../shared/types/question';
import { setNativeValue, tick } from './nativeEvents';
import type { FillResult } from './radio';

/**
 * 填空：按空位顺序用原生 setter 赋值 + 派发完整输入/失焦事件，然后**读回校验**。
 * 读回不等于原值 → 说明页面吞了值（受控组件/校验拦截），报告失败。
 */
export async function fillBlanks(
  parsed: ParsedQuestion,
  values: string[],
): Promise<FillResult> {
  const inputs = parsed.blankInputs;
  if (inputs.length === 0) return { ok: false, reason: '页面上找不到填空输入框' };
  if (values.length !== inputs.length) {
    return {
      ok: false,
      reason: `空位数不匹配：页面 ${inputs.length} 个，答案 ${values.length} 个`,
    };
  }

  for (let i = 0; i < inputs.length; i++) {
    const inp = inputs[i];
    inp.scrollIntoView({ block: 'center' });
    inp.focus();
    setNativeValue(inp, values[i]);
    // 学习通多版填空题依赖 keyup / blur 同步到隐藏域并触发后台实时保存
    inp.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
    inp.dispatchEvent(new Event('blur', { bubbles: true }));
    inp.blur();
  }
  await tick();

  // 读回校验
  const bad: number[] = [];
  for (let i = 0; i < inputs.length; i++) {
    const actual = inputs[i].value.trim();
    const expected = values[i].trim();
    if (actual !== expected) bad.push(i + 1);
  }
  if (bad.length) return { ok: false, reason: `第 ${bad.join(',')} 空的值未生效（可能被页面逻辑改写）` };
  return { ok: true };
}
