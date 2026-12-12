import type { ParsedQuestion } from '../../../shared/types/question';
import { setNativeValue, tick } from './nativeEvents';
import type { FillResult } from './radio';

/**
 * 简答题 = UEditor 富文本或原生 textarea（学习通不同版本有差异）。
 * 直接给隐藏 textarea.value 赋值对 UEditor 无效 —— UEditor 把输入区放在 iframe 里。
 *
 * 策略：
 *  1. 精确定位本题容器内的 UEditor iframe，写入 body.innerHTML + 派发完整事件 + 同步底层 mirror textarea；
 *  2. 若无 UEditor iframe，回退查找本题内可见原生 <textarea>，原生 setter 写入 + blur + 读回校验。
 */
export async function fillUEditor(
  parsed: ParsedQuestion,
  text: string,
): Promise<FillResult> {
  // ── 1. UEditor iframe（限定在本题容器内精确查找） ──
  const iframe =
    (parsed.editorId
      ? parsed.element.querySelector<HTMLIFrameElement>(
          `iframe[id="${CSS.escape(parsed.editorId)}"]`,
        )
      : null) ??
    parsed.element.querySelector<HTMLIFrameElement>(
      '.edui-editor-iframeholder iframe, iframe[id^="ueditor"], iframe[id^="editor"]',
    );

  if (iframe) {
    try {
      const doc = iframe.contentDocument;
      if (doc?.body) {
        const html = `<p>${escapeHtml(text)}</p>`;
        doc.body.innerHTML = html;

        for (const type of ['input', 'keyup', 'change', 'blur']) {
          doc.body.dispatchEvent(new Event(type, { bubbles: true }));
        }
        iframe.dispatchEvent(new Event('change', { bubbles: true }));

        const mirror = parsed.element.querySelector<HTMLTextAreaElement>(
          'textarea[id^="ueditor"], textarea.edui-default, textarea[name^="ueditor"], textarea[name^="answer"]',
        );
        if (mirror) {
          setNativeValue(mirror, html);
          mirror.dispatchEvent(new Event('blur', { bubbles: true }));
        }
        await tick();

        const readBack = (doc.body.textContent ?? '').trim();
        const probe = text.trim().slice(0, 20);
        if (probe && readBack.includes(probe)) {
          return mirror
            ? { ok: true, reason: undefined }
            : {
                ok: true,
                reason: '已写入编辑器，但未找到底层 textarea 同步（提交前请肉眼确认）',
              };
        }
      }
    } catch {
      /* 跨域 iframe 拿不到 contentDocument，继续往下 */
    }
  }

  // ── 2. 可见原生 textarea 兜底 ──
  const textarea = Array.from(
    parsed.element.querySelectorAll<HTMLTextAreaElement>('textarea'),
  ).find((ta) => ta.offsetParent !== null && !ta.id.startsWith('ueditor'));

  if (textarea) {
    textarea.scrollIntoView({ block: 'center' });
    textarea.focus();
    setNativeValue(textarea, text);
    textarea.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
    textarea.dispatchEvent(new Event('blur', { bubbles: true }));
    textarea.blur();
    await tick();

    if (textarea.value.trim() === text.trim()) {
      return { ok: true };
    }
    return { ok: false, reason: '简答题文本框写入后未生效' };
  }

  return {
    ok: false,
    reason: '简答题回填失败（未找到可用编辑器或文本框）',
  };
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\n/g, '</p><p>');
}
