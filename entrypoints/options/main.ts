import { browser } from '#imports';
import { getSettings, saveSettings } from '../../shared/storage';
import { sendToBackground } from '../../shared/messaging';
import { NUMBER_RANGES, sanitizeSettings, validateApiBase } from '../../shared/settingsSanitize';
import { setThemeMode, subscribeTheme, type ThemeMode } from '../../shared/theme';
import type { Settings } from '../../shared/types/settings';

const FIELDS: (keyof Settings)[] = [
  'apiBase',
  'apiKey',
  'model',
  'visionModel',
  'concurrency',
  'minGapMs',
  'maxGapMs',
  'maxPerMinute',
  'retries',
  'minConfidence',
  'validateRetries',
  'thinkingEffort',
  'videoRate',
];
const CHECKS: (keyof Settings)[] = [
  'enabled',
  'autoRun',
  'thinking',
  'reviewLowConfidence',
  'videoMuted',
  'videoAutoNext',
  'videoAutoStart',
];

function syncWidgetsFromForm(): void {
  // 1. 总开关视觉标签
  const enabledEl = document.getElementById('enabled') as HTMLInputElement | null;
  const masterToggle = document.getElementById('master-toggle');
  const enabledLabel = document.getElementById('enabled-label');
  if (enabledEl && masterToggle && enabledLabel) {
    masterToggle.classList.toggle('paused', !enabledEl.checked);
    enabledLabel.textContent = enabledEl.checked ? '已启用' : '已暂停';
  }

  // 2. 置信度滑块 & 文案
  const confInput = document.getElementById('minConfidence') as HTMLInputElement | null;
  const confRange = document.getElementById('minConfidenceRange') as HTMLInputElement | null;
  const confBadge = document.getElementById('conf-badge');
  if (confInput && confRange && confBadge) {
    const val = Math.min(1, Math.max(0, Number(confInput.value || 0.6)));
    confRange.value = String(val);
    const label = val >= 0.8 ? '严苛宁空' : val >= 0.55 ? '推荐平衡' : '宽松作答';
    confBadge.textContent = `${val.toFixed(2)} · ${label}`;
  }

  // 3. 并发滑块 & 调度摘要
  const concInput = document.getElementById('concurrency') as HTMLInputElement | null;
  const concRange = document.getElementById('concurrencyRange') as HTMLInputElement | null;
  const concBadge = document.getElementById('conc-badge');
  if (concInput && concRange && concBadge) {
    const c = Math.min(10, Math.max(1, Number(concInput.value || 3)));
    concRange.value = String(c);
    concBadge.textContent = `${c} 并发`;
  }

  const minGap = Number((document.getElementById('minGapMs') as HTMLInputElement | null)?.value || 200);
  const maxGap = Number((document.getElementById('maxGapMs') as HTMLInputElement | null)?.value || 800);
  const rpm = Number((document.getElementById('maxPerMinute') as HTMLInputElement | null)?.value || 60);
  const conc = Number(concInput?.value || 3);
  const summary = document.getElementById('sched-summary');
  if (summary) {
    summary.textContent = `当前策略：同时最多 ${conc} 题 · 抖动 ${minGap}~${maxGap} ms · 限流 ${rpm} 次/分`;
  }

  // 4. 思考强度分段按钮同步
  const effortSel = document.getElementById('thinkingEffort') as HTMLSelectElement | null;
  if (effortSel) {
    document.querySelectorAll<HTMLButtonElement>('#effort-seg .seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.effort === effortSel.value);
    });
  }

  // 5. 供应商预设高亮
  const apiBase = ((document.getElementById('apiBase') as HTMLInputElement | null)?.value ?? '').trim();
  document.querySelectorAll<HTMLButtonElement>('#provider-presets .preset-chip').forEach((chip) => {
    const base = chip.dataset.base ?? '';
    chip.classList.toggle('active', apiBase !== '' && apiBase.replace(/\/+$/, '') === base.replace(/\/+$/, ''));
  });

  // 6. 视频倍速预设高亮
  const videoRate = Number((document.getElementById('videoRate') as HTMLInputElement | null)?.value || 1.5);
  document.querySelectorAll<HTMLButtonElement>('#video-rate-presets .preset-chip').forEach((chip) => {
    const r = Number(chip.dataset.vrate);
    chip.classList.toggle('active', Math.abs(r - videoRate) < 0.01);
  });
}

/** 把设置回填到表单 */
function fillForm(s: Settings): void {
  for (const k of FIELDS) {
    const el = document.getElementById(k) as HTMLInputElement | null;
    if (el) el.value = String(s[k] ?? '');
  }
  for (const k of CHECKS) {
    const el = document.getElementById(k) as HTMLInputElement | null;
    if (el) el.checked = Boolean(s[k]);
  }
  syncWidgetsFromForm();
}

let toastTimer: number | undefined;
function toast(msg: string, color = 'var(--success)'): void {
  const el = document.getElementById('saved');
  if (!el) return;
  window.clearTimeout(toastTimer);
  el.textContent = msg;
  el.style.color = color;
  el.style.opacity = '1';
  toastTimer = window.setTimeout(() => {
    el.style.opacity = '0';
  }, 3200);
}

function setConnBanner(kind: 'ok' | 'err' | 'info' | 'hide', msg = ''): void {
  const el = document.getElementById('test-status');
  if (!el) return;
  if (kind === 'hide') {
    el.className = 'conn-banner';
    el.textContent = '';
    return;
  }
  el.className = `conn-banner show ${kind}`;
  el.textContent = msg;
}

let clampedNotice = false;

function collectRawPatch(): Record<string, unknown> {
  const raw: Record<string, unknown> = {};
  clampedNotice = false;

  for (const k of FIELDS) {
    const el = document.getElementById(k) as HTMLInputElement | null;
    if (!el) continue;

    if (el.type !== 'number') {
      raw[k] = el.value.trim();
      continue;
    }
    // ★ 空值跳过（保留旧值），不能存 0
    if (el.value.trim() === '') continue;

    const num = Number(el.value);
    if (!Number.isFinite(num)) continue;

    const range = NUMBER_RANGES[k];
    if (range && (num < range.min || num > range.max)) clampedNotice = true;
    raw[k] = num;
  }

  for (const k of CHECKS) {
    const el = document.getElementById(k) as HTMLInputElement | null;
    if (el) raw[k] = el.checked;
  }
  return raw;
}

/** 若用户填了非预设域名的 apiBase，按需向浏览器申请该 origin 的主机权限 */
async function ensureOriginPermission(apiBase: string): Promise<boolean> {
  if (!apiBase) return true;
  const check = validateApiBase(apiBase);
  if (!check.ok) {
    toast(check.error, 'var(--danger)');
    return false;
  }
  const pattern = `${check.origin}/*`;
  try {
    const perms = browser.permissions;
    if (!perms?.contains || !perms?.request) return true;
    const has = await perms.contains({ origins: [pattern] });
    if (has) return true;
    return await perms.request({ origins: [pattern] });
  } catch {
    return true;
  }
}

function bindInteractiveControls(): void {
  // 主题切换
  subscribeTheme((mode, resolved) => {
    document.documentElement.dataset.theme = resolved;
    document.querySelectorAll<HTMLButtonElement>('[data-theme-choice]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.themeChoice === mode);
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-theme-choice]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const m = btn.dataset.themeChoice as ThemeMode;
      void setThemeMode(m);
    });
  });

  // 左侧导航高亮
  const navLinks = Array.from(document.querySelectorAll<HTMLAnchorElement>('.sidenav .nav-link'));
  navLinks.forEach((link) => {
    link.addEventListener('click', () => {
      navLinks.forEach((l) => l.classList.remove('active'));
      link.classList.add('active');
    });
  });

  // 供应商预设
  document.querySelectorAll<HTMLButtonElement>('#provider-presets .preset-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const baseInput = document.getElementById('apiBase') as HTMLInputElement | null;
      const modelInput = document.getElementById('model') as HTMLInputElement | null;
      if (baseInput && chip.dataset.base) baseInput.value = chip.dataset.base;
      if (modelInput && chip.dataset.model) {
        modelInput.placeholder = chip.dataset.model;
        if (!modelInput.value.trim()) modelInput.value = chip.dataset.model;
      }
      syncWidgetsFromForm();
    });
  });

  // API Key 显隐切换
  const keyInput = document.getElementById('apiKey') as HTMLInputElement | null;
  const eyeBtn = document.getElementById('toggle-key');
  eyeBtn?.addEventListener('click', () => {
    if (!keyInput) return;
    const show = keyInput.type === 'password';
    keyInput.type = show ? 'text' : 'password';
    eyeBtn.textContent = show ? '隐藏' : '显示';
  });

  // 滑块 <-> 数值输入框双向联动
  const bindSlider = (rangeId: string, numId: string) => {
    const range = document.getElementById(rangeId) as HTMLInputElement | null;
    const num = document.getElementById(numId) as HTMLInputElement | null;
    range?.addEventListener('input', () => {
      if (num) num.value = range.value;
      syncWidgetsFromForm();
    });
    num?.addEventListener('input', () => syncWidgetsFromForm());
  };
  bindSlider('minConfidenceRange', 'minConfidence');
  bindSlider('concurrencyRange', 'concurrency');

  ['enabled', 'apiBase', 'minGapMs', 'maxGapMs', 'maxPerMinute', 'videoRate'].forEach((id) => {
    document.getElementById(id)?.addEventListener('input', () => syncWidgetsFromForm());
    document.getElementById(id)?.addEventListener('change', () => syncWidgetsFromForm());
  });

  // 视频倍速预设芯片点击
  document.querySelectorAll<HTMLButtonElement>('#video-rate-presets .preset-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const vr = document.getElementById('videoRate') as HTMLInputElement | null;
      if (vr && chip.dataset.vrate) vr.value = chip.dataset.vrate;
      syncWidgetsFromForm();
    });
  });

  // 思考强度分段控制
  const effortSel = document.getElementById('thinkingEffort') as HTMLSelectElement | null;
  document.querySelectorAll<HTMLButtonElement>('#effort-seg .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (effortSel && btn.dataset.effort) {
        effortSel.value = btn.dataset.effort;
        syncWidgetsFromForm();
      }
    });
  });
}

async function init(): Promise<void> {
  const verEl = document.getElementById('ver');
  if (verEl) {
    try {
      verEl.textContent = `v${browser.runtime.getManifest().version}`;
    } catch {
      /* 忽略 */
    }
  }

  bindInteractiveControls();
  fillForm(await getSettings());

  document.getElementById('save')?.addEventListener('click', async () => {
    const raw = collectRawPatch();
    const apiBase = String(raw.apiBase ?? '');
    if (apiBase) {
      const check = validateApiBase(apiBase);
      if (!check.ok) {
        toast(check.error, 'var(--danger)');
        return;
      }
      const granted = await ensureOriginPermission(apiBase);
      if (!granted) {
        toast('未授予该 API 域名访问权限，接口请求可能被拦截', 'var(--warn)');
      }
    }

    const sanitized = sanitizeSettings(raw);
    if (!sanitized.ok) {
      toast(sanitized.error, 'var(--danger)');
      return;
    }
    const saved = await saveSettings(sanitized.patch);
    fillForm(saved);
    if (clampedNotice || sanitized.clamped) {
      toast('已保存 ✓（部分数值已按有效范围修正）', 'var(--warn)');
    } else {
      toast('已保存 ✓');
    }
  });

  const testBtn = document.getElementById('test') as HTMLButtonElement | null;
  testBtn?.addEventListener('click', async () => {
    const raw = collectRawPatch();
    const sanitized = sanitizeSettings(raw);
    if (!sanitized.ok) {
      toast(sanitized.error, 'var(--danger)');
      setConnBanner('err', sanitized.error);
      return;
    }
    const apiBase = String(sanitized.patch.apiBase ?? '');
    if (apiBase) {
      const check = validateApiBase(apiBase);
      if (!check.ok) {
        toast(check.error, 'var(--danger)');
        setConnBanner('err', check.error);
        return;
      }
      await ensureOriginPermission(apiBase);
    }

    testBtn.disabled = true;
    toast('正在测试连接…', 'var(--accent)');
    setConnBanner('info', '正在向模型端点发送测试请求…');
    try {
      const res = await sendToBackground('TEST_CONNECTION', sanitized.patch);
      toast(res.message, res.ok ? 'var(--success)' : 'var(--danger)');
      setConnBanner(res.ok ? 'ok' : 'err', res.message);
    } catch (err) {
      const msg = `测试失败：${(err as Error).message}`;
      toast(msg, 'var(--danger)');
      setConnBanner('err', msg);
    } finally {
      testBtn.disabled = false;
    }
  });

  // ── 导出配置 ──
  document.getElementById('export')?.addEventListener('click', async () => {
    const s = await getSettings();
    const text = JSON.stringify(s);
    const ta = document.getElementById('cfg') as HTMLTextAreaElement | null;
    if (ta) ta.value = text;
    try {
      await navigator.clipboard.writeText(text);
      toast('已导出并复制到剪贴板（含 API Key，勿外发）');
    } catch {
      toast('已导出到下方文本框，请手动复制', 'var(--warn)');
    }
  });

  // ── 导入配置（严格白名单与范围校验） ──
  document.getElementById('import')?.addEventListener('click', async () => {
    const ta = document.getElementById('cfg') as HTMLTextAreaElement | null;
    const raw = ta?.value.trim() ?? '';
    if (!raw) {
      toast('先把导出的配置粘进文本框', 'var(--danger)');
      return;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      const sanitized = sanitizeSettings(parsed);
      if (!sanitized.ok) {
        toast(`导入失败：${sanitized.error}`, 'var(--danger)');
        return;
      }
      const apiBase = String(sanitized.patch.apiBase ?? '');
      if (apiBase && !validateApiBase(apiBase).ok) {
        toast('导入失败：API 地址格式不合法', 'var(--danger)');
        return;
      }
      const saved = await saveSettings(sanitized.patch);
      fillForm(saved);
      toast(
        sanitized.clamped ? '导入成功 ✓（越界参数已修正）' : '导入成功 ✓',
        sanitized.clamped ? 'var(--warn)' : 'var(--success)',
      );
    } catch {
      toast('导入失败：不是合法的配置文本', 'var(--danger)');
    }
  });
}

void init();
