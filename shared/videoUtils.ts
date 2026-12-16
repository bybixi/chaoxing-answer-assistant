/**
 * 视频助手纯工具函数（无浏览器扩展 #imports，可被 Vitest 直接单测）。
 */

export function clampVideoRate(rate: number): number {
  if (!Number.isFinite(rate)) return 1.5;
  return Math.min(2, Math.max(0.5, Math.round(rate * 100) / 100));
}

export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function isVisibleModal(el: HTMLElement): boolean {
  for (let node: HTMLElement | null = el; node; node = node.parentElement) {
    if (node.hidden || node.getAttribute('aria-hidden') === 'true') return false;
    if (node.style.display === 'none' || node.style.visibility === 'hidden' || node.style.opacity === '0') {
      return false;
    }
    if (typeof getComputedStyle === 'function') {
      const cs = getComputedStyle(node);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
    }
  }
  return true;
}

const VERIFY_KEYWORDS = /验证码|滑块验证|人机验证|人脸识别|安全验证/;

/**
 * 探测页面上是否弹出人机验证 / 验证码 / 人脸识别弹窗。
 * 注意：绝不做任何绕过或自动识别，仅用于立即暂停播放与切节，提示用户手动完成。
 */
export function detectVerificationGate(root: ParentNode = document): boolean {
  const selectors =
    '.captcha, [class*="captcha"], #validate, .cx-dialog, .maskDiv, [role="dialog"], .popWindow, .el-dialog, .layui-layer';
  const candidates = Array.from(root.querySelectorAll<HTMLElement>(selectors));
  for (const el of candidates) {
    if (!isVisibleModal(el)) continue;
    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (VERIFY_KEYWORDS.test(text)) return true;
    const cls = `${el.id} ${el.className}`.toLowerCase();
    if ((cls.includes('captcha') || cls.includes('validate')) && (text.length > 0 || el.querySelector('img, canvas, input'))) {
      return true;
    }
  }
  return false;
}
