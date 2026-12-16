import type { DiagnosticEntry } from '../../shared/diagnostics';
import { sendToBackground } from '../../shared/messaging';

const localTime = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

function renderRow(row: DiagnosticEntry): HTMLLIElement {
  const li = document.createElement('li');
  const time = document.createElement('time');
  time.dateTime = new Date(row.time).toISOString();
  time.textContent = localTime.format(row.time);
  time.title = new Date(row.time).toLocaleString('zh-CN');
  const event = document.createElement('strong');
  event.textContent = row.event;
  li.append(time, event);
  if (row.detail) {
    const detail = document.createElement('span');
    detail.textContent = row.detail;
    li.append(detail);
  }
  return li;
}

function download(rows: DiagnosticEntry[]): void {
  const blob = new Blob([JSON.stringify(rows)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = 'zhida-diagnostics-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
    link.click();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export function bindDiagnostics(): void {
  const section = document.getElementById('sec-diagnostics')!;
  const list = document.getElementById('diagnostics-list')!;
  const status = document.getElementById('diagnostics-status')!;
  const refresh = document.getElementById('diagnostics-refresh') as HTMLButtonElement;
  const clear = document.getElementById('diagnostics-clear') as HTMLButtonElement;
  const save = document.getElementById('diagnostics-export') as HTMLButtonElement;
  let rows: DiagnosticEntry[] = [];

  async function update(action: 'list' | 'clear'): Promise<void> {
    if (refresh.disabled) return;
    refresh.disabled = clear.disabled = save.disabled = true;
    status.classList.remove('error');
    status.textContent = action === 'list' ? '正在读取…' : '正在清空…';
    try {
      const { entries } = await sendToBackground('DIAGNOSTICS', action);
      // 按写入顺序倒排，相同毫秒内的事件也保持顺序。只导出已展示的三个字段。
      const next = entries.map(({ time, event, detail }) => ({ time, event, detail })).reverse();
      list.replaceChildren(...next.map(renderRow));
      rows = next;
      list.hidden = !rows.length;
      list.scrollTop = 0;
      status.textContent = rows.length
        ? `${rows.length} 条记录 · ${new Date().toLocaleTimeString('zh-CN')} 更新`
        : action === 'clear' ? '已清空日志' : '暂无日志';
    } catch {
      status.classList.add('error');
      status.textContent = action === 'list' ? '读取失败，请刷新重试' : '清空失败，请刷新后重试';
    } finally {
      refresh.disabled = false;
      clear.disabled = save.disabled = !rows.length;
    }
  }

  refresh.addEventListener('click', () => void update('list'));
  clear.addEventListener('click', () => {
    if (window.confirm('清空本机全部运行日志？此操作无法撤销，不影响设置。')) void update('clear');
  });
  save.addEventListener('click', () => {
    try {
      download(rows);
    } catch {
      status.classList.add('error');
      status.textContent = '导出失败，请重试';
    }
  });

  // 仅首次滚动到日志区时加载，避免每次打开设置都传输日志。
  if (typeof IntersectionObserver !== 'undefined') {
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      void update('list');
    });
    observer.observe(section);
  }
}
