/**
 * 章节测验提交 / 重做确认弹窗识别工具（同时供测验子 iframe 与顶层学习页复用）。
 *
 * 超星学习通在点击测验 iframe 内的「提交」按钮后，确认弹窗（如「提示 · 确认提交?」）
 * 可能渲染在测验 iframe 内部、卡片容器 #iframe，或顶层 studentstudy 文档中。
 */

const DIALOG_SELECTOR =
  '[role=dialog],[aria-modal=true],.layui-layer,.popWindow,.cx-dialog,.el-dialog,.popDiv,[class*="popDiv"],.confirmPop,[class*="confirmPop"],.cx-modal,.workPop';
const MASK_SELECTOR = '.maskDiv,[class*="maskDiv"]';
const BUTTON_SELECTOR =
  'a,button,input[type=button],input[type=submit],[role=button],span[onclick],div[onclick]';

const IGNORE_BTN_TEXT =
  /^(取消|确定|确认|返回课程|提交|确认提交|确定提交|提交作业|提交答案|确认重做)$/;
const CANCEL_LABEL = /^(取消|关闭)$/;
const SUBMIT_OK_LABEL = /^(确定|确认|提交|确认提交|确定提交|提交作业|提交答案)$/;
const RETRY_OK_LABEL = /^(确定|确认|确认重做)$/;
const SUBMIT_PROMPT = /(?:确定|确认|是否)(?:要|立即)?(?:提交|交卷)/;
const RETRY_PROMPT = /(?:确定|确认|是否)(?:要|立即)?(?:重做|重新作答)/;
const WARNING_PROMPT =
  /未答|漏答|未完成|空题|未作答|未做|未填写|没有(?:作答|答完|完成|填写)|扣分|覆盖|放弃|取消提交|无法|不足/;

function isVisible(el: HTMLElement): boolean {
  const win = el.ownerDocument.defaultView;
  if (!el.isConnected || el.closest('[hidden],[aria-hidden=true]')) return false;
  if (el.getClientRects().length === 0) return false;
  for (let node: HTMLElement | null = el; node; node = node.parentElement) {
    if (node.hidden || node.getAttribute('aria-hidden') === 'true') return false;
    const cs = win?.getComputedStyle ? win.getComputedStyle(node) : node.style;
    if (cs.display === 'none' || /hidden|collapse/.test(cs.visibility) || cs.opacity === '0') {
      return false;
    }
  }
  return true;
}

function innermost(list: HTMLElement[]): HTMLElement[] {
  return list.filter((el) => !list.some((other) => other !== el && el.contains(other)));
}

export function findVisibleDialogs(doc: Document = document): HTMLElement[] {
  const direct = Array.from(doc.querySelectorAll<HTMLElement>(DIALOG_SELECTOR)).filter(isVisible);
  if (direct.length) return innermost(direct);
  const masks = Array.from(doc.querySelectorAll<HTMLElement>(MASK_SELECTOR)).filter(isVisible);
  return innermost(masks);
}

function findDialogButton(dialog: HTMLElement, label: RegExp): HTMLElement | undefined {
  const matches = Array.from(dialog.querySelectorAll<HTMLElement>(BUTTON_SELECTOR)).filter((el) => {
    const raw = el instanceof HTMLInputElement ? el.value : el.innerText || el.textContent || '';
    return label.test(raw.replace(/\s/g, '')) && isVisible(el);
  });
  const unique = matches.filter(
    (el) =>
      !matches.some((child) => child !== el && el.contains(child)) &&
      !el.closest(':disabled,.disabled,[aria-disabled=true],[inert]'),
  );
  return unique.length === 1 ? unique[0] : undefined;
}

export function readDialogPrompt(dialog: HTMLElement): string {
  const body = dialog.cloneNode(true) as HTMLElement;
  body.querySelectorAll('button,a,input,[role=button]').forEach((el) => {
    const raw = el instanceof HTMLInputElement ? el.value : el.textContent ?? '';
    if (IGNORE_BTN_TEXT.test(raw.replace(/\s/g, ''))) el.remove();
  });
  return (body.textContent ?? '').replace(/\s/g, '');
}

export interface ConfirmMatch {
  ok: HTMLElement;
  prompt: string;
}

function findCustomModalCandidates(doc: Document): HTMLElement[] {
  const win = doc.defaultView;
  const out: HTMLElement[] = [];
  for (const el of Array.from(doc.querySelectorAll<HTMLElement>('div,section'))) {
    if (!isVisible(el)) continue;
    const cs = win?.getComputedStyle ? win.getComputedStyle(el) : el.style;
    if (cs.position !== 'fixed' && cs.position !== 'absolute') continue;
    const textLen = (el.textContent ?? '').replace(/\s/g, '').length;
    if (textLen === 0 || textLen > 120) continue;
    if (!findDialogButton(el, CANCEL_LABEL)) continue;
    out.push(el);
  }
  return innermost(out);
}

/**
 * 在指定文档（如顶层 studentstudy 或 #iframe）中查找唯一的、无风险的提交/重做确认弹窗。
 */
export function findSafeConfirmDialog(
  kind: 'submit' | 'retry',
  doc: Document = document,
): ConfirmMatch | null {
  const known = findVisibleDialogs(doc);
  const candidates = known.length ? known : findCustomModalCandidates(doc);
  if (!candidates.length) return null;

  const expected = kind === 'submit' ? SUBMIT_PROMPT : RETRY_PROMPT;
  const okLabel = kind === 'submit' ? SUBMIT_OK_LABEL : RETRY_OK_LABEL;

  const matched: ConfirmMatch[] = [];
  for (const dialog of candidates) {
    const prompt = readDialogPrompt(dialog);
    if (WARNING_PROMPT.test(prompt)) return null;
    if (!expected.test(prompt)) continue;
    const ok = findDialogButton(dialog, okLabel);
    if (ok) matched.push({ ok, prompt });
  }
  return matched.length === 1 ? matched[0] : null;
}
