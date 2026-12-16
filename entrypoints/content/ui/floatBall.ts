import { browser, storage } from '#imports';
import { onMessage, sendToBackground } from '../../../shared/messaging';
import type { RunState, VideoState } from '../../../shared/types/messages';
import { nextThemeMode, setThemeMode, subscribeTheme, THEME_LABEL, type ThemeMode } from '../../../shared/theme';
import { formatTime } from '../../../shared/videoUtils';
import { getSettings } from '../../../shared/storage';
import { createScreenWakeLock } from '../../../shared/wakeLock';
import { solveCurrentQuestion } from '../single';
import { runWholePage, stopWholePage } from '../wholePage';
import { detectPageShape, isExamPage, isExamStylePage } from '../parse/exam';
import { bindChapter } from '../chapterFlow';
import { isStudyPage } from '../chapterDom';

/**
 * 浮球指令中心（顶层 frame，Shadow DOM 隔离，完整适配浅色 / 深色 / 跟随系统）。
 *
 * 特性：
 *  - 可拖动、松手自动吸边、位置与隐藏态跨页面导航持久化
 *  - 球体集成实时 SVG 进度环，运行中直观展示答题进度
 *  - 面板自适应左右/上下弹出，含阶段状态徽标、4 项 KPI 网格、进度条、主题切换、快捷跳转设置页与逐题说明流
 *  - 严格保留全部交互事件与嵌套 iframe 远程路由（CMD_START / CMD_STOP / CMD_SINGLE）
 */

interface UiState {
  x: number | null;
  y: number | null;
  hidden: boolean;
}

const DEFAULT_UI: UiState = { x: null, y: null, hidden: false };
const BALL = 54;
const TAB_W = 26;
const TAB_H = 50;
const MARGIN = 16;
const HOST_ID = 'zhida-floatball-host';
const RING_R = 23;
const RING_CIRC = 2 * Math.PI * RING_R;

let shellBooted = false;

export function startShell(): void {
  if (shellBooted) return;
  shellBooted = true;
  document.getElementById(HOST_ID)?.remove();

  const uiItem = storage.defineItem<UiState>('local:ui', { fallback: DEFAULT_UI });

  // ────────────────────────── 结构 ──────────────────────────
  const host = document.createElement('div');
  host.id = HOST_ID;
  host.style.cssText =
    'all:initial; position:fixed; z-index:2147483647; opacity:0; transition:opacity .15s;';
  const shadow = host.attachShadow({ mode: 'closed' });

  const style = document.createElement('style');
  style.textContent = `
    :host {
      --zd-bg: rgba(255, 255, 255, 0.94);
      --zd-surface: #f8fafc;
      --zd-surface-2: #f1f5f9;
      --zd-border: rgba(15, 23, 42, 0.1);
      --zd-text: #0f172a;
      --zd-text-sub: #475569;
      --zd-text-muted: #64748b;
      --zd-accent: #2563eb;
      --zd-accent-2: #4f46e5;
      --zd-accent-soft: rgba(37, 99, 235, 0.1);
      --zd-ok: #059669;
      --zd-ok-soft: rgba(5, 150, 105, 0.12);
      --zd-warn: #d97706;
      --zd-warn-soft: rgba(217, 119, 6, 0.12);
      --zd-err: #dc2626;
      --zd-err-soft: rgba(220, 38, 38, 0.12);
      --zd-shadow: 0 14px 36px rgba(15, 23, 42, 0.18), 0 2px 8px rgba(15, 23, 42, 0.08);
      --zd-ball-shadow: 0 6px 18px rgba(37, 99, 235, 0.35);
    }

    :host([data-theme="dark"]) {
      --zd-bg: rgba(17, 24, 39, 0.93);
      --zd-surface: rgba(30, 41, 59, 0.72);
      --zd-surface-2: rgba(30, 41, 59, 0.95);
      --zd-border: rgba(148, 163, 184, 0.16);
      --zd-text: #f1f5f9;
      --zd-text-sub: #cbd5e1;
      --zd-text-muted: #94a3b8;
      --zd-accent: #60a5fa;
      --zd-accent-2: #818cf8;
      --zd-accent-soft: rgba(96, 165, 250, 0.16);
      --zd-ok: #34d399;
      --zd-ok-soft: rgba(52, 211, 153, 0.15);
      --zd-warn: #fbbf24;
      --zd-warn-soft: rgba(251, 191, 36, 0.15);
      --zd-err: #f87171;
      --zd-err-soft: rgba(248, 113, 113, 0.16);
      --zd-shadow: 0 18px 44px rgba(0, 0, 0, 0.52), 0 2px 10px rgba(0, 0, 0, 0.35);
      --zd-ball-shadow: 0 8px 22px rgba(0, 0, 0, 0.55);
    }

    * {
      box-sizing: border-box;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
    }

    /* ── 悬浮球本体 ── */
    .ball {
      position: relative;
      width: ${BALL}px;
      height: ${BALL}px;
      border-radius: 17px;
      background: linear-gradient(135deg, #1e3a8a, #2563eb 55%, #6366f1);
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: grab;
      overflow: hidden;
      box-shadow: var(--zd-ball-shadow);
      border: 1px solid rgba(255, 255, 255, 0.22);
      user-select: none;
      transition: transform .16s ease, box-shadow .2s ease;
      touch-action: none;
    }
    .ball:active { cursor: grabbing; }
    .ball:hover { transform: scale(1.06); }
    .ball img { width: 100%; height: 100%; display: block; pointer-events: none; border-radius: 16px; }
    .ball.running { box-shadow: 0 0 0 3px rgba(52, 211, 153, 0.55), var(--zd-ball-shadow); }

    .ring {
      position: absolute;
      inset: 0;
      width: ${BALL}px;
      height: ${BALL}px;
      pointer-events: none;
      transform: rotate(-90deg);
      opacity: 0;
      transition: opacity .2s;
    }
    .ball.running .ring { opacity: 1; }
    .ring-track {
      fill: none;
      stroke: rgba(255, 255, 255, 0.22);
      stroke-width: 3;
    }
    .ring-fill {
      fill: none;
      stroke: #34d399;
      stroke-width: 3;
      stroke-linecap: round;
      stroke-dasharray: ${RING_CIRC};
      stroke-dashoffset: ${RING_CIRC};
      transition: stroke-dashoffset .3s ease;
    }

    /* ── 贴边收起小角标 ── */
    .tab {
      display: none;
      width: ${TAB_W}px;
      height: ${TAB_H}px;
      overflow: hidden;
      background: var(--zd-bg);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      border: 1px solid var(--zd-border);
      align-items: center;
      justify-content: center;
      cursor: pointer;
      box-shadow: var(--zd-shadow);
      opacity: .76;
      transition: opacity .18s, transform .18s;
    }
    .tab:hover { opacity: 1; }
    .tabInner {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 2px;
      width: 100%;
      height: 100%;
      color: var(--zd-text);
    }
    .tab img { width: 15px; height: 15px; border-radius: 4px; display: block; pointer-events: none; }
    .tab .chev { font-size: 11px; color: var(--zd-text-muted); line-height: 1; pointer-events: none; }
    .tab .dot {
      display: none;
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--zd-ok);
    }
    .tab.running .dot { display: block; }
    :host(.side-right) .tab { border-radius: 12px 0 0 12px; border-right: 0; }
    :host(.side-left)  .tab { border-radius: 0 12px 12px 0; border-left: 0; }

    :host(.host-hidden) .ball, :host(.host-hidden) .panel { display: none !important; }
    :host(.host-hidden) .tab { display: flex; }

    /* ── 指令面板 ── */
    .panel {
      position: absolute;
      width: 308px;
      background: var(--zd-bg);
      color: var(--zd-text);
      border: 1px solid var(--zd-border);
      backdrop-filter: blur(16px);
      -webkit-backdrop-filter: blur(16px);
      border-radius: 16px;
      box-shadow: var(--zd-shadow);
      padding: 14px;
      font-size: 12.5px;
      display: none;
    }
    .panel.open { display: block; }
    :host(.side-right) .panel { right: 0; left: auto; }
    :host(.side-left)  .panel { left: 0; right: auto; }
    :host(.panel-up)   .panel { bottom: ${BALL + 10}px; top: auto; }
    :host(.panel-down) .panel { top: ${BALL + 10}px; bottom: auto; }

    .head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 10px;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
    }
    .brand img { width: 20px; height: 20px; border-radius: 6px; flex-shrink: 0; }
    .title { font-size: 13.5px; font-weight: 700; white-space: nowrap; }

    .phase-badge {
      display: inline-flex;
      align-items: center;
      padding: 2px 7px;
      border-radius: 999px;
      font-size: 10.5px;
      font-weight: 600;
      background: var(--zd-surface-2);
      color: var(--zd-text-muted);
      white-space: nowrap;
    }
    .phase-badge.running { background: var(--zd-accent-soft); color: var(--zd-accent); }
    .phase-badge.done { background: var(--zd-ok-soft); color: var(--zd-ok); }
    .phase-badge.error { background: var(--zd-err-soft); color: var(--zd-err); }
    .phase-badge.stopped { background: var(--zd-warn-soft); color: var(--zd-warn); }

    .head-actions {
      display: flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }
    .icon-btn {
      border: 1px solid transparent;
      background: var(--zd-surface);
      color: var(--zd-text-muted);
      border-radius: 8px;
      width: 26px;
      height: 26px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      padding: 0;
      font-family: inherit;
      transition: background .15s, color .15s, border-color .15s;
    }
    .icon-btn:hover {
      background: var(--zd-surface-2);
      color: var(--zd-text);
      border-color: var(--zd-border);
    }

    /* ── 进度条 ── */
    .progress-wrap {
      margin-bottom: 10px;
    }
    .progress-meta {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 11px;
      color: var(--zd-text-muted);
      margin-bottom: 5px;
    }
    .progress-bar {
      height: 6px;
      border-radius: 999px;
      background: var(--zd-surface-2);
      overflow: hidden;
    }
    .progress-fill {
      height: 100%;
      width: 0%;
      border-radius: 999px;
      background: linear-gradient(90deg, var(--zd-accent), var(--zd-accent-2));
      transition: width .25s ease;
    }

    /* ── 4 格统计 KPI ── */
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 6px;
      margin-bottom: 10px;
    }
    .kpi {
      background: var(--zd-surface);
      border: 1px solid var(--zd-border);
      border-radius: 10px;
      padding: 6px 4px;
      text-align: center;
    }
    .kpi-val {
      font-size: 14px;
      font-weight: 700;
      color: var(--zd-text);
      line-height: 1.2;
    }
    .kpi.ok .kpi-val { color: var(--zd-ok); }
    .kpi.warn .kpi-val { color: var(--zd-warn); }
    .kpi.err .kpi-val { color: var(--zd-err); }
    .kpi-lbl {
      font-size: 10px;
      color: var(--zd-text-muted);
      margin-top: 2px;
    }

    /* ── 状态、诊断与反馈卡片 ── */
    .msg {
      background: var(--zd-surface);
      border: 1px solid var(--zd-border);
      border-radius: 9px;
      padding: 7px 9px;
      color: var(--zd-text-sub);
      font-size: 11.5px;
      line-height: 1.45;
      word-break: break-word;
      max-height: 58px;
      overflow: auto;
    }
    .diag, .single {
      margin-top: 7px;
      padding: 6px 9px;
      border-radius: 8px;
      font-size: 11.5px;
      line-height: 1.4;
      word-break: break-word;
      display: none;
      background: var(--zd-surface);
      border: 1px solid var(--zd-border);
      color: var(--zd-text-muted);
    }
    .diag.on, .single.on { display: block; }

    .notes {
      margin-top: 7px;
      border-radius: 9px;
      padding: 6px 8px;
      background: var(--zd-warn-soft);
      color: var(--zd-warn);
      font-size: 11px;
      line-height: 1.45;
      max-height: 92px;
      overflow: auto;
      display: none;
      flex-direction: column;
      gap: 3px;
    }
    .notes.on { display: flex; }
    .note-item {
      word-break: break-word;
    }

    /* ── 动作按钮 ── */
    .row {
      display: flex;
      gap: 8px;
      margin-top: 10px;
    }
    .row button {
      flex: 1;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      border: 1px solid var(--zd-border);
      border-radius: 10px;
      padding: 8px 10px;
      cursor: pointer;
      font-size: 12.5px;
      font-weight: 600;
      background: var(--zd-surface);
      color: var(--zd-text);
      font-family: inherit;
      transition: transform .1s, opacity .15s, background .15s;
    }
    .row button:hover:not(:disabled) { background: var(--zd-surface-2); }
    .row button:active:not(:disabled) { transform: scale(0.98); }
    .row button.primary {
      border-color: transparent;
      background: linear-gradient(135deg, var(--zd-accent), var(--zd-accent-2));
      color: #ffffff;
    }
    .row button.primary:hover:not(:disabled) { opacity: 0.92; }
    .row button.danger {
      border-color: rgba(239, 68, 68, 0.28);
      background: var(--zd-err-soft);
      color: var(--zd-err);
    }
    .row button.danger:hover:not(:disabled) { opacity: 0.88; }
    .row button:disabled { opacity: .45; cursor: not-allowed; }

    .hint {
      margin-top: 8px;
      color: var(--zd-text-muted);
      font-size: 10.5px;
      text-align: center;
      opacity: 0.8;
    }

    /* ── 双功能选项卡（答题助手 / 视频助手） ── */
    .mode-tabs {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 4px;
      padding: 3px;
      border-radius: 10px;
      background: var(--zd-surface);
      border: 1px solid var(--zd-border);
      margin-bottom: 10px;
    }
    .mode-tab {
      border: 0;
      background: transparent;
      color: var(--zd-text-muted);
      font-size: 11.5px;
      font-weight: 600;
      padding: 5px 8px;
      border-radius: 7px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      font-family: inherit;
      transition: background .15s, color .15s;
    }
    .mode-tab:hover { color: var(--zd-text); }
    .mode-tab.active {
      background: var(--zd-surface-2);
      color: var(--zd-text);
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
    }
    .mode-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--zd-ok);
      display: none;
    }
    .mode-dot.on { display: inline-block; }
    .pane { display: none; }
    .pane.active { display: block; }

    /* ── 视频助手控件 ── */
    .v-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 8px;
    }
    .v-pill {
      display: inline-flex;
      align-items: center;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 10.5px;
      font-weight: 600;
      background: var(--zd-surface);
      border: 1px solid var(--zd-border);
      color: var(--zd-text-muted);
    }
    .v-pill.ok { background: var(--zd-ok-soft); color: var(--zd-ok); border-color: transparent; }
    .v-chips {
      display: grid;
      grid-template-columns: repeat(5, minmax(0, 1fr));
      gap: 5px;
      margin-bottom: 10px;
    }
    .v-chip {
      border: 1px solid var(--zd-border);
      background: var(--zd-surface);
      color: var(--zd-text-sub);
      border-radius: 8px;
      padding: 5px 2px;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
      font-family: inherit;
      text-align: center;
      transition: border-color .15s, background .15s, color .15s;
    }
    .v-chip:hover { border-color: var(--zd-accent); color: var(--zd-accent); }
    .v-chip.active {
      background: var(--zd-accent-soft);
      border-color: var(--zd-accent);
      color: var(--zd-accent);
    }
    .v-warn {
      margin-top: 7px;
      padding: 7px 9px;
      border-radius: 9px;
      background: var(--zd-err-soft);
      color: var(--zd-err);
      font-size: 11.5px;
      line-height: 1.4;
      display: none;
    }
    .v-warn.on { display: block; }
  `;

  function iconImg(path: string, fallbackText: string, parent: HTMLElement): void {
    try {
      const img = document.createElement('img');
      img.src = browser.runtime.getURL(path as never);
      img.alt = '';
      img.addEventListener('error', () => {
        img.remove();
        if (!parent.textContent) parent.textContent = fallbackText;
      });
      parent.appendChild(img);
    } catch {
      parent.textContent = fallbackText;
    }
  }

  const ball = document.createElement('div');
  ball.className = 'ball';
  iconImg('/icon/48.png', '智答', ball);

  const ringSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  ringSvg.setAttribute('class', 'ring');
  ringSvg.setAttribute('viewBox', `0 0 ${BALL} ${BALL}`);
  const ringTrack = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
  ringTrack.setAttribute('class', 'ring-track');
  ringTrack.setAttribute('cx', String(BALL / 2));
  ringTrack.setAttribute('cy', String(BALL / 2));
  ringTrack.setAttribute('r', String(RING_R));
  const ringFill = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
  ringFill.setAttribute('class', 'ring-fill');
  ringFill.setAttribute('cx', String(BALL / 2));
  ringFill.setAttribute('cy', String(BALL / 2));
  ringFill.setAttribute('r', String(RING_R));
  ringSvg.append(ringTrack, ringFill);
  ball.appendChild(ringSvg);

  const tab = document.createElement('div');
  tab.className = 'tab';
  tab.title = '智答（点击展开）';
  {
    const wrap = document.createElement('span');
    wrap.className = 'tabInner';
    const dot = document.createElement('span');
    dot.className = 'dot';
    wrap.appendChild(dot);
    iconImg('/icon/32.png', '智', wrap);
    const chev = document.createElement('span');
    chev.className = 'chev';
    wrap.appendChild(chev);
    tab.appendChild(wrap);
  }

  const panel = document.createElement('div');
  panel.className = 'panel';
  panel.innerHTML = `
    <div class="head">
      <div class="brand">
        <span id="zd-head-icon"></span>
        <span class="title">智答</span>
        <span class="phase-badge" id="zd-phase">就绪</span>
      </div>
      <div class="head-actions">
        <button type="button" class="icon-btn" id="zd-theme" title="切换主题">◐</button>
        <button type="button" class="icon-btn" id="zd-settings" title="打开设置">⚙</button>
        <button type="button" class="icon-btn" id="zd-hide" title="收起为贴边角标">▸</button>
      </div>
    </div>

    <div class="mode-tabs" role="tablist">
      <button type="button" class="mode-tab active" id="zd-tab-quiz" data-pane="quiz">答题助手</button>
      <button type="button" class="mode-tab" id="zd-tab-video" data-pane="video">
        <span>视频助手</span><span class="mode-dot" id="zd-v-dot"></span>
      </button>
    </div>

    <div class="pane active" id="zd-pane-quiz">
      <div class="progress-wrap">
        <div class="progress-meta">
          <span id="zd-prog-label">总体进度</span>
          <span id="zd-prog-pct">0%</span>
        </div>
        <div class="progress-bar"><div class="progress-fill" id="zd-prog-fill"></div></div>
      </div>

      <div class="kpi-grid">
        <div class="kpi"><div class="kpi-val" id="zd-total">0</div><div class="kpi-lbl">总题</div></div>
        <div class="kpi ok"><div class="kpi-val" id="zd-done">0</div><div class="kpi-lbl">已填</div></div>
        <div class="kpi warn"><div class="kpi-val" id="zd-empty">0</div><div class="kpi-lbl">留空</div></div>
        <div class="kpi err"><div class="kpi-val" id="zd-fail">0</div><div class="kpi-lbl">失败</div></div>
      </div>

      <div class="msg" id="zd-msg">${isStudyPage()?'单独答题只填答案。需要提交并继续播放，请选择联动。':'打开作业页后点击「开始」'}</div>
      <div class="diag" id="zd-diag"></div>
      <div class="notes" id="zd-notes"></div>
      <div class="single" id="zd-single"></div>

      <div class="row">
        <button type="button" class="primary" id="zd-start">${isStudyPage()?'整卷仅填答案':'开始整卷'}</button>
        <button type="button" class="danger" id="zd-stop">停止</button>
      </div>
      <div class="row">
        <button type="button" id="zd-current">只答当前题</button>
      </div>
      ${isStudyPage()?'<div class="row"><button type="button" class="primary" id="zd-quiz-flow">联动 · 测验提交后继续播放</button></div>':''}
    </div>

    <div class="pane" id="zd-pane-video">
      <div class="v-head">
        <span class="v-pill" id="zd-v-status">待机</span>
        <span class="v-pill" id="zd-v-count">已连播 0 节</span>
      </div>

      <div class="progress-wrap">
        <div class="progress-meta">
          <span id="zd-v-time">00:00 / 00:00</span>
          <span id="zd-v-pct">0%</span>
        </div>
        <div class="progress-bar"><div class="progress-fill" id="zd-v-fill"></div></div>
      </div>

      <div class="v-chips" id="zd-v-rates">
        <button type="button" class="v-chip" data-rate="1">1×</button>
        <button type="button" class="v-chip" data-rate="1.25">1.25×</button>
        <button type="button" class="v-chip active" data-rate="1.5">1.5×</button>
        <button type="button" class="v-chip" data-rate="2">2×</button>
        <button type="button" class="v-chip" id="zd-v-mute">静音 ✓</button>
      </div>

      <div class="msg" id="zd-v-msg">打开课程视频页后点击「开始连播」</div>
      <div id="zd-chapter-row" hidden>
        <div class="row"><button type="button" class="primary" id="zd-chapter">联动 · 视频弹题与章节测验</button></div>
        <div class="diag on" id="zd-mixed-note">联动会自动提交。章节测验未满分且允许重做时再试一次。</div>
      </div>
      <div class="v-warn" id="zd-v-warn"></div>

      <div class="row">
        <button type="button" id="zd-v-start">仅连播视频</button>
        <button type="button" class="danger" id="zd-v-stop">停止</button>
      </div>
      <div class="row">
        <button type="button" id="zd-v-next">切换下一节</button>
      </div>
    </div>

    <div class="hint">拖动圆球移动 · 松手自动吸边</div>
  `;

  const headIconSlot = panel.querySelector('#zd-head-icon') as HTMLElement | null;
  if (headIconSlot) iconImg('/icon/32.png', '', headIconSlot);

  shadow.append(style, ball, panel, tab);
  document.documentElement.appendChild(host);

  // ────────────────────────── 主题订阅 ──────────────────────────
  let activeThemeMode: ThemeMode = 'system';
  const themeBtn = shadow.querySelector('#zd-theme') as HTMLButtonElement | null;
  const THEME_ICON: Record<ThemeMode, string> = {
    system: '◐',
    light: '☀',
    dark: '☾',
  };

  subscribeTheme((mode, resolved) => {
    activeThemeMode = mode;
    host.dataset.theme = resolved;
    if (themeBtn) {
      themeBtn.textContent = THEME_ICON[mode];
      themeBtn.title = `主题：${THEME_LABEL[mode]}（点击切换）`;
    }
  });

  themeBtn?.addEventListener('click', () => {
    void setThemeMode(nextThemeMode(activeThemeMode));
  });

  shadow.querySelector('#zd-settings')?.addEventListener('click', () => {
    void sendToBackground('OPEN_OPTIONS', undefined).catch(() => {});
  });

  // ────────────────────────── 状态与布局 ──────────────────────────
  const pos = { x: 0, y: 0 };
  let hidden = false;
  let open = false;
  let wasBusy = false;
  let quizBusy = false;
  let videoBusy = false;
  let mixedBusy = false;
  const screenLock = createScreenWakeLock();
  const syncScreenLock = () => {
    const active = videoBusy || mixedBusy;
    if (!active) {
      screenLock.setActive(false);
      return;
    }
    void getSettings()
      .then((cfg) => {
        screenLock.setActive(Boolean((videoBusy || mixedBusy) && cfg.enabled && cfg.videoKeepAwake !== false));
      })
      .catch(() => {});
  };
  let solvePollTimer: number | undefined;
  let currentVideoRate = 1.5;
  let currentVideoMuted = true;
  let activePane: 'quiz' | 'video' = isStudyPage() ? 'video' : 'quiz';

  const switchPane = (pane: 'quiz' | 'video') => {
    activePane = pane;
    shadow.querySelectorAll<HTMLButtonElement>('.mode-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.pane === pane);
    });
    shadow.querySelector('#zd-pane-quiz')?.classList.toggle('active', pane === 'quiz');
    shadow.querySelector('#zd-pane-video')?.classList.toggle('active', pane === 'video');
  };

  shadow.querySelectorAll<HTMLButtonElement>('.mode-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = btn.dataset.pane === 'video' ? 'video' : 'quiz';
      switchPane(p);
    });
  });
  switchPane(activePane);

  const clampY = (y: number) =>
    Math.min(Math.max(y, MARGIN), Math.max(MARGIN, window.innerHeight - BALL - MARGIN));

  function layout(): void {
    const vw = window.innerWidth;
    const sideLeft = pos.x + BALL / 2 < vw / 2;
    host.classList.toggle('side-left', sideLeft);
    host.classList.toggle('side-right', !sideLeft);
    host.classList.toggle('host-hidden', hidden);

    const needUp = BALL + 10 + 380;
    const canUp = pos.y > needUp;
    host.classList.toggle('panel-up', canUp);
    host.classList.toggle('panel-down', !canUp);

    if (hidden) {
      const y = Math.min(
        Math.max(pos.y, MARGIN),
        Math.max(MARGIN, window.innerHeight - TAB_H - MARGIN),
      );
      host.style.left = `${sideLeft ? 0 : vw - TAB_W}px`;
      host.style.top = `${y}px`;
      host.style.width = `${TAB_W}px`;
      host.style.height = `${TAB_H}px`;
      const chev = tab.querySelector('.chev');
      if (chev) chev.textContent = sideLeft ? '›' : '‹';
    } else {
      pos.y = clampY(pos.y);
      pos.x = Math.min(Math.max(pos.x, MARGIN), Math.max(MARGIN, vw - BALL - MARGIN));
      host.style.left = `${pos.x}px`;
      host.style.top = `${pos.y}px`;
      host.style.width = `${BALL}px`;
      host.style.height = `${BALL}px`;
    }
  }

  function setPos(x: number, y: number): void {
    pos.x = x;
    pos.y = y;
    layout();
  }

  function snapToEdge(): void {
    const sideLeft = pos.x + BALL / 2 < window.innerWidth / 2;
    pos.x = sideLeft ? MARGIN : window.innerWidth - BALL - MARGIN;
    layout();
    void persist();
  }

  async function persist(): Promise<void> {
    try {
      await uiItem.setValue({ x: pos.x, y: pos.y, hidden });
    } catch {
      /* 存储失败不影响使用 */
    }
  }

  // ────────────────────────── 拖动 / 点击 ──────────────────────────
  let drag: { sx: number; sy: number; ox: number; oy: number; moved: boolean } | null = null;

  ball.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    drag = { sx: e.clientX, sy: e.clientY, ox: pos.x, oy: pos.y, moved: false };
    try {
      ball.setPointerCapture(e.pointerId);
    } catch {
      /* 忽略 */
    }
  });

  ball.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.sx;
    const dy = e.clientY - drag.sy;
    if (!drag.moved && Math.hypot(dx, dy) < 5) return;
    drag.moved = true;
    if (open) togglePanel(false);
    setPos(drag.ox + dx, drag.oy + dy);
  });

  function endDrag(e: PointerEvent): void {
    if (!drag) return;
    const moved = drag.moved;
    drag = null;
    try {
      ball.releasePointerCapture(e.pointerId);
    } catch {
      /* 忽略 */
    }
    if (moved) snapToEdge();
    else togglePanel();
  }
  ball.addEventListener('pointerup', endDrag);
  ball.addEventListener('pointercancel', endDrag);

  function togglePanel(next?: boolean): void {
    open = next ?? !open;
    panel.classList.toggle('open', open);
  }

  function setHidden(next: boolean): void {
    hidden = next;
    if (hidden) togglePanel(false);
    layout();
    void persist();
  }

  tab.addEventListener('click', () => setHidden(false));
  shadow.querySelector('#zd-hide')!.addEventListener('click', () => setHidden(true));

  window.addEventListener('resize', () => layout());

  // ────────────────────────── 渲染 ──────────────────────────
  const setText = (id: string, t: string) => {
    const el = shadow.querySelector(`#${id}`);
    if (el) el.textContent = t;
  };

  const PHASE_LABEL: Record<RunState['phase'], string> = {
    idle: '就绪',
    collect: '采集中',
    solve: 'AI 求解',
    fill: '回填中',
    done: '已完成',
    stopped: '已停止',
    error: '出错',
  };

  const render = (s: RunState | null) => {
    if (!s) return;
    setText('zd-total', String(s.total));
    setText('zd-done', String(s.done));
    setText('zd-empty', String(s.empty));
    setText('zd-fail', String(s.failed));
    setText('zd-msg', s.message || PHASE_LABEL[s.phase]);

    const phaseEl = shadow.querySelector('#zd-phase');
    if (phaseEl) {
      const incomplete = s.phase === 'done' && s.empty + s.failed > 0;
      phaseEl.textContent = incomplete ? (s.done ? '部分已填' : '未填入') : PHASE_LABEL[s.phase];
      const cls =
        s.phase === 'collect' || s.phase === 'solve' || s.phase === 'fill'
          ? 'running'
          : s.phase === 'done' || s.phase === 'error' || s.phase === 'stopped'
            ? s.phase
            : '';
      phaseEl.className = `phase-badge ${incomplete ? 'error' : cls}`.trim();
    }

    // 进度百分比：优先按已回填数，collect/solve 阶段同步按 cursor 推进（不再在求解阶段显示 0/N）
    const processed = s.done + s.empty + s.failed;
    const activeCount =
      processed > 0
        ? processed
        : s.phase === 'collect' || s.phase === 'solve'
          ? s.cursor
          : 0;
    const ratio = s.total > 0 ? Math.min(1, Math.max(0, activeCount / s.total)) : 0;
    const pct = Math.round(ratio * 100);
    setText('zd-prog-pct', s.total > 0 ? `${activeCount}/${s.total} · ${pct}%` : `${pct}%`);
    const fillEl = shadow.querySelector('#zd-prog-fill') as HTMLElement | null;
    if (fillEl) fillEl.style.width = `${pct}%`;
    ringFill.style.strokeDashoffset = String(RING_CIRC * (1 - ratio));

    // ★ 求解期间每 15 秒轻查一次 QUERY_STATE：即使 SW 被浏览器意外回收，也能自动唤醒续算剩余题目
    if (s.active && s.phase === 'solve') {
      if (solvePollTimer === undefined) {
        solvePollTimer = window.setInterval(() => {
          void sendToBackground('QUERY_STATE', undefined)
            .then((r) => render((r as { state: RunState | null }).state))
            .catch(() => {});
        }, 15_000);
      }
    } else if (solvePollTimer !== undefined) {
      window.clearInterval(solvePollTimer);
      solvePollTimer = undefined;
    }

    const notesEl = shadow.querySelector('#zd-notes') as HTMLElement | null;
    if (notesEl) {
      const notes = s.notes ?? [];
      notesEl.replaceChildren();
      for (const n of notes) {
        const item = document.createElement('div');
        item.className = 'note-item';
        item.textContent = n;
        notesEl.appendChild(item);
      }
      notesEl.classList.toggle('on', notes.length > 0);
    }

    const busy = s.active && (s.phase === 'collect' || s.phase === 'solve' || s.phase === 'fill');
    quizBusy = busy;
    ball.classList.toggle('running', quizBusy || videoBusy || mixedBusy);
    tab.classList.toggle('running', quizBusy || videoBusy || mixedBusy);
    syncScreenLock();
    const startBtn = shadow.querySelector('#zd-start') as HTMLButtonElement | null;
    if (startBtn) startBtn.disabled = busy;

    if (busy && !wasBusy && !open && !hidden && !shadow.querySelector<HTMLButtonElement>('#zd-chapter')?.disabled) {
      open = true;
      panel.classList.add('open');
      switchPane('quiz');
    }
    wasBusy = busy;
  };

  const renderVideo = (vs: VideoState | null) => {
    if (!vs) return;
    currentVideoRate = vs.rate;
    currentVideoMuted = vs.muted;
    videoBusy = vs.active;

    const dot = shadow.querySelector('#zd-v-dot');
    dot?.classList.toggle('on', vs.active || vs.hasVideo);

    const statusEl = shadow.querySelector('#zd-v-status');
    if (statusEl) {
      statusEl.textContent = vs.active
        ? vs.playing
          ? '连播中'
          : '准备中'
        : vs.ended
          ? '已播完'
          : vs.hasVideo
            ? '已就绪'
            : '待机';
      statusEl.className = vs.active ? 'v-pill ok' : 'v-pill';
    }
    setText('zd-v-count', `已连播 ${vs.completedCount} 节`);

    const ratio = vs.duration > 0 ? Math.min(1, Math.max(0, vs.currentTime / vs.duration)) : 0;
    const pct = Math.round(ratio * 100);
    setText('zd-v-time', `${formatTime(vs.currentTime)} / ${formatTime(vs.duration)}`);
    setText('zd-v-pct', `${pct}%`);
    const vFill = shadow.querySelector('#zd-v-fill') as HTMLElement | null;
    if (vFill) vFill.style.width = `${pct}%`;

    // 若当前没有答题任务在跑，则浮球外圈进度环实时显示视频进度
    if (!quizBusy) {
      ringFill.style.strokeDashoffset = String(RING_CIRC * (1 - ratio));
    }
    ball.classList.toggle('running', quizBusy || videoBusy || mixedBusy);
    tab.classList.toggle('running', quizBusy || videoBusy || mixedBusy);
    syncScreenLock();

    shadow.querySelectorAll<HTMLButtonElement>('#zd-v-rates .v-chip[data-rate]').forEach((chip) => {
      const r = Number(chip.dataset.rate);
      chip.classList.toggle('active', Math.abs(r - currentVideoRate) < 0.01);
    });
    const muteBtn = shadow.querySelector('#zd-v-mute');
    if (muteBtn) {
      muteBtn.textContent = currentVideoMuted ? '静音 ✓' : '有声';
      muteBtn.classList.toggle('active', currentVideoMuted);
    }

    if (vs.message) setText('zd-v-msg', vs.message);

    const warnEl = shadow.querySelector('#zd-v-warn') as HTMLElement | null;
    if (warnEl) {
      warnEl.textContent = vs.warning ?? '';
      warnEl.classList.toggle('on', Boolean(vs.warning));
    }

    const vStart = shadow.querySelector('#zd-v-start') as HTMLButtonElement | null;
    if (vStart) vStart.disabled = vs.active;
  };

  // ────────────────────────── 事件接线 ──────────────────────────
  if (isStudyPage()) {
    const quizFlowBtn = shadow.querySelector<HTMLButtonElement>('#zd-quiz-flow');
    bindChapter(shadow, () => quizBusy, {
      getVideoOptions: () => ({ rate: currentVideoRate, muted: currentVideoMuted }),
      onStateChange: (running) => {
        mixedBusy = running;
        ball.classList.toggle('running', quizBusy || videoBusy || mixedBusy);
        tab.classList.toggle('running', quizBusy || videoBusy || mixedBusy);
        syncScreenLock();
        if (quizFlowBtn) {
          quizFlowBtn.disabled = running;
          quizFlowBtn.textContent = running ? '联动运行中' : '联动 · 测验提交后继续播放';
        }
      },
    });
    quizFlowBtn?.addEventListener('click',()=>{
      switchPane('video');
      shadow.querySelector<HTMLButtonElement>('#zd-chapter')?.click();
    });
  }
  // A plain video run also needs a top-page heartbeat. A lost ended event
  // otherwise produces no more messages to wake a suspended service worker.
  let checkingVideo = false;
  let checkActive = false;
  let videoRevision = 0;
  const checkVideo = async () => {
    if (checkingVideo) return;
    checkingVideo = true;
    const revision = videoRevision;
    try {
      const {state,active} = await sendToBackground('QUERY_VIDEO_STATE',undefined);
      if (revision !== videoRevision) return;
      checkActive = active ?? !!state?.active;
      renderVideo(state);
    } catch { /* wait for the next heartbeat */ }
    finally { checkingVideo=false; }
  };
  const pulse = () => {
    if ((checkActive || videoBusy) && !shadow.querySelector<HTMLButtonElement>('#zd-chapter')?.disabled)
      void checkVideo();
  };
  window.setInterval(pulse,15000);
  window.addEventListener('pageshow',pulse);
  window.addEventListener('focus',()=>{
    screenLock.onVisible();
    pulse();
  });
  document.addEventListener('visibilitychange',()=>{
    screenLock.onVisible();
    pulse();
  });
  window.addEventListener('pagehide',()=>screenLock.setActive(false));
  shadow.querySelector('#zd-start')!.addEventListener('click', () => {
    const shape = detectPageShape();
    const diagBox = shadow.querySelector('#zd-diag') as HTMLElement;
    const styleLabel = isExamStylePage() ? '结构化' : '旧版';

    if (shape.mode === 'whole' && shape.total > 0) {
      diagBox.textContent = `检测：${shape.diag} → 就地作答（${styleLabel}）`;
      diagBox.style.color = 'var(--zd-text-muted)';
      diagBox.classList.add('on');
      void runWholePage();
      return;
    }

    if (shape.mode === 'paged' || isExamPage()) {
      diagBox.textContent = `检测：${shape.diag} → 逐题模式`;
      diagBox.style.color = 'var(--zd-text-muted)';
      diagBox.classList.add('on');
      if (shape.total === 0) {
        diagBox.textContent += ' —— 没检测到题目，请确认页面已加载完成';
        diagBox.style.color = 'var(--zd-warn)';
        return;
      }
      void sendToBackground('RUN_CMD', 'start').catch((err: unknown) => {
        diagBox.textContent += ` —— 启动失败：${(err as Error).message}`;
        diagBox.style.color = 'var(--zd-err)';
      });
      return;
    }

    diagBox.textContent = '检测：顶层无题，已向答题子页面发送开始指令…';
    diagBox.style.color = 'var(--zd-text-muted)';
    diagBox.classList.add('on');
    void sendToBackground('CMD_START', undefined).catch((err: unknown) => {
      diagBox.textContent = `启动失败：${(err as Error).message}`;
      diagBox.style.color = 'var(--zd-err)';
    });
  });

  shadow.querySelector('#zd-stop')!.addEventListener('click', () => {
    stopWholePage();
    void sendToBackground('RUN_CMD', 'stop').catch(() => {});
    void sendToBackground('CMD_STOP', undefined).catch(() => {});
  });

  const singleBtn = shadow.querySelector('#zd-current') as HTMLButtonElement;
  const singleMsg = shadow.querySelector('#zd-single') as HTMLElement;
  singleBtn.addEventListener('click', async () => {
    singleBtn.disabled = true;
    singleMsg.textContent = '正在求解本题…';
    singleMsg.style.color = 'var(--zd-text-muted)';
    singleMsg.classList.add('on');
    try {
      const shape = detectPageShape();
      const r =
        shape.total > 0 || isExamPage()
          ? await solveCurrentQuestion()
          : await sendToBackground('CMD_SINGLE', undefined);
      singleMsg.textContent = r.message;
      singleMsg.style.color = r.ok ? 'var(--zd-ok)' : 'var(--zd-warn)';
    } catch (err) {
      singleMsg.textContent = `出错了：${(err as Error).message}`;
      singleMsg.style.color = 'var(--zd-err)';
    } finally {
      singleBtn.disabled = false;
    }
  });

  onMessage('ENGINE_STATE', async (state) => {
    render(state);
    return { ok: true };
  });

  onMessage('VIDEO_STATE', async (state) => {
    videoRevision++;
    checkActive=state.active;
    renderVideo(state);
    return { ok: true };
  });

  // ── 视频助手事件接线 ──
  shadow.querySelector('#zd-v-start')?.addEventListener('click', () => {
    void sendToBackground('VIDEO_CMD', {
      action: 'start',
      rate: currentVideoRate,
      muted: currentVideoMuted,
    }).catch((err: unknown) => {
      setText('zd-v-msg', `启动失败：${(err as Error).message}`);
    });
  });

  shadow.querySelector('#zd-v-stop')?.addEventListener('click', () => {
    void sendToBackground('VIDEO_CMD', { action: 'stop' }).catch(() => {});
  });

  shadow.querySelectorAll<HTMLButtonElement>('#zd-v-rates .v-chip[data-rate]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const rate = Number(chip.dataset.rate);
      if (!Number.isFinite(rate)) return;
      currentVideoRate = rate;
      shadow.querySelectorAll<HTMLButtonElement>('#zd-v-rates .v-chip[data-rate]').forEach((c) => {
        c.classList.toggle('active', c === chip);
      });
      void sendToBackground('VIDEO_CMD', { action: 'setRate', rate }).catch(() => {});
    });
  });

  shadow.querySelector('#zd-v-mute')?.addEventListener('click', () => {
    currentVideoMuted = !currentVideoMuted;
    const muteBtn = shadow.querySelector('#zd-v-mute');
    if (muteBtn) {
      muteBtn.textContent = currentVideoMuted ? '静音 ✓' : '有声';
      muteBtn.classList.toggle('active', currentVideoMuted);
    }
    void sendToBackground('VIDEO_CMD', { action: 'setMute', muted: currentVideoMuted }).catch(() => {});
  });

  shadow.querySelector('#zd-v-next')?.addEventListener('click', async () => {
    const res = await sendToBackground('CHAPTER_NEXT', undefined).catch((err: unknown) => ({
      ok: false,
      message: (err as Error).message,
    }));
    setText('zd-v-msg', res.message);
  });

  // ────────────────────────── 初始化 ──────────────────────────
  void (async () => {
    let saved: UiState = DEFAULT_UI;
    try {
      saved = await uiItem.getValue();
    } catch {
      /* 忽略，用默认位置 */
    }
    hidden = Boolean(saved.hidden);
    pos.x = typeof saved.x === 'number' ? saved.x : window.innerWidth - BALL - MARGIN;
    pos.y = typeof saved.y === 'number' ? saved.y : window.innerHeight - BALL - MARGIN;
    layout();
    host.style.opacity = '1';
    void sendToBackground('QUERY_STATE', undefined)
      .then((r) => render((r as { state: RunState | null }).state))
      .catch(() => {});
    void checkVideo();
  })();
}
