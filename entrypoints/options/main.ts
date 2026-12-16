import { browser } from '#imports';
import { getSettings, saveSettings } from '../../shared/storage';
import { sendToBackground } from '../../shared/messaging';
import { sameApiEndpoint, sanitizeSettings } from '../../shared/settingsSanitize';
import { setThemeMode, subscribeTheme, type ThemeMode } from '../../shared/theme';
import type { Settings } from '../../shared/types/settings';
import { bindDiagnostics } from './diagnostics';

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
  'videoKeepAwake',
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

let keyBase = '';
let boundKey = '';
let revision = 0;

function invalidateTest(): void {
  revision++;
  setConnBanner('hide');
}

function checkKeyBinding(): void {
  const base = (document.getElementById('apiBase') as HTMLInputElement).value.trim();
  const key = document.getElementById('apiKey') as HTMLInputElement;
  if (key.value.trim() && key.value.trim() === boundKey && !sameApiEndpoint(keyBase, base)) {
    key.value = '';
    toast('API 地址已切换，请重新填写 API Key', 'var(--warn)');
  }
}

/** 把设置回填到表单 */
function fillForm(s: Settings): void {
  keyBase = s.apiBase;
  boundKey = String(s.apiKey ?? '').trim();
  invalidateTest();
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



function collectRawPatch(): Record<string, unknown> {
  const raw: Record<string, unknown> = {};
  checkKeyBinding();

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

    raw[k] = num;
  }

  for (const k of CHECKS) {
    const el = document.getElementById(k) as HTMLInputElement | null;
    if (el) raw[k] = el.checked;
  }
  return raw;
}

async function ensureOriginPermission(apiBase?: string): Promise<void> {
  if (!apiBase) return;
  // Chrome 主机匹配模式按协议和主机申请，密钥绑定仍区分端口和路径。
  const url = new URL(apiBase);
  const permissions = { origins: [url.protocol + '//' + url.hostname + '/*'] };
  const perms = browser.permissions;
  try {
    if (await perms.contains(permissions)) return;
    if (await perms.request(permissions)) return;
  } catch {
    throw new Error('无法检查或申请 API 主机访问权限');
  }
  throw new Error('未授予 API 主机访问权限，操作已取消');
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
      checkKeyBinding();
      invalidateTest();
      if (modelInput && chip.dataset.model) {
        modelInput.placeholder = chip.dataset.model;
        if (!modelInput.value.trim()) modelInput.value = chip.dataset.model;
      }
      syncWidgetsFromForm();
    });
  });

  // API Key 显隐切换
  const keyInput = document.getElementById('apiKey') as HTMLInputElement | null;
  const baseInput = document.getElementById('apiBase') as HTMLInputElement;
  baseInput.addEventListener('change', () => {
    checkKeyBinding();
    invalidateTest();
  });
  keyInput?.addEventListener('input', () => {
    keyBase = baseInput.value.trim();
    boundKey = keyInput.value.trim();
  });
  for (const id of ['apiBase', 'apiKey', 'model', 'thinking', 'thinkingEffort']) {
    document.getElementById(id)?.addEventListener('input', invalidateTest);
  }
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
        invalidateTest();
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
  bindDiagnostics();
  fillForm(await getSettings());

  async function persist(raw: unknown, importing: boolean): Promise<void> {
    const result = sanitizeSettings(raw);
    if (!result.ok) throw new Error(result.error);
    const { patch } = result;
    if (!Object.keys(patch).length) throw new Error('没有有效的配置项');
    if (patch.apiKey && !patch.apiBase) throw new Error('请同时提供 API 地址和 API Key');
    const start = revision;
    await ensureOriginPermission(patch.apiBase);
    if (start !== revision) throw new Error('接口配置已变化，请重新操作');
    const saved = await saveSettings(patch);
    if (start === revision) fillForm(saved);
    const corrected = result.clamped || (patch.minGapMs ?? saved.minGapMs) !== saved.minGapMs;
    const message = importing ? '导入成功 ✓' : '已保存 ✓';
    toast(corrected ? message + '（部分参数已按有效范围修正）' : message,
      corrected ? 'var(--warn)' : 'var(--success)');
  }

  const saveBtn = document.getElementById('save') as HTMLButtonElement;
  const importBtn = document.getElementById('import') as HTMLButtonElement;
  for (const button of [saveBtn, importBtn]) {
    button.addEventListener('click', async () => {
      const importing = button === importBtn;
      saveBtn.disabled = importBtn.disabled = true;
      try {
        const raw = importing
          ? JSON.parse((document.getElementById('cfg') as HTMLTextAreaElement).value)
          : collectRawPatch();
        await persist(raw, importing);
      } catch (err) {
        const message = err instanceof SyntaxError ? '请粘贴合法的 JSON 配置' : (err as Error).message;
        toast((importing ? '导入失败：' : '保存失败：') + message, 'var(--danger)');
      } finally {
        saveBtn.disabled = importBtn.disabled = false;
      }
    });
  }

  const testBtn = document.getElementById('test') as HTMLButtonElement;
  testBtn.addEventListener('click', async () => {
    testBtn.disabled = true;
    const start = revision;
    try {
      const result = sanitizeSettings(collectRawPatch());
      if (!result.ok) throw new Error(result.error);
      const { apiBase, apiKey, model, thinking, thinkingEffort } = result.patch;
      if (!apiBase || !apiKey || !model) throw new Error('请先填写 API 地址、API Key 和文本模型名');
      await ensureOriginPermission(apiBase);
      if (revision !== start) return;
      setConnBanner('info', '正在向模型端点发送测试请求…');
      const res = await sendToBackground('TEST_CONNECTION', { apiBase, apiKey, model, thinking, thinkingEffort });
      if (revision !== start) return;
      toast(res.message, res.ok ? 'var(--success)' : 'var(--danger)');
      setConnBanner(res.ok ? 'ok' : 'err', res.message);
    } catch (err) {
      if (revision !== start) return;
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
}

void init().catch(() => toast('读取设置失败，请重新打开设置页', 'var(--danger)'));
