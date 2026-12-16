import { readFileSync } from 'node:fs';
import { Window } from 'happy-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDiagnostics } from '../shared/diagnostics';
import { DEFAULT_SETTINGS } from '../shared/types/settings';

const send = vi.hoisted(() => vi.fn());
vi.mock('#imports', () => ({ browser: { runtime: { getManifest: () => ({ version: 'test' }) } } }));
vi.mock('../shared/messaging', () => ({ sendToBackground: send }));
vi.mock('../shared/storage', () => ({
  getSettings: async () => ({ ...DEFAULT_SETTINGS, apiKey: 'settings-only' }),
  saveSettings: vi.fn(),
}));
vi.mock('../shared/theme', () => ({
  subscribeTheme: (cb: (mode: string, resolved: string) => void) => cb('dark', 'dark'),
  setThemeMode: vi.fn(),
}));

function memory() {
  const data: Record<string, unknown> = { settings: { apiKey: 'settings-only' }, theme: 'dark' };
  const store = {
    get: vi.fn(async (key: string) => ({ [key]: data[key] })),
    set: vi.fn(async (items: Record<string, unknown>) => { Object.assign(data, items); }),
  };
  return { data, store, log: createDiagnostics(store) };
}

describe('诊断日志存储', () => {
  it('并发追加保留最新 500 条，跨实例重读，清空不修改设置', async () => {
    const { log, data, store } = memory();
    expect(await log.list()).toEqual([]);
    await Promise.all(Array.from({ length: 501 }, (_, i) => log.append(String(i))));
    const rows = await createDiagnostics(store).list();
    expect(rows.map(row => row.event)).toEqual(Array.from({ length: 500 }, (_, i) => String(i + 1)));
    expect(rows[0]).toEqual({ time: expect.any(Number), event: '1', detail: '' });
    await log.clear();
    expect(await log.list()).toEqual([]);
    expect(data).toEqual({ settings: { apiKey: 'settings-only' }, theme: 'dark', diagnostics: [] });
  });

  it('读取和清空排在异步写入之后，写入失败不会阻塞后续操作', async () => {
    const { store, log } = memory();
    store.set.mockRejectedValueOnce(new Error('quota'));
    const failure = expect(log.append('失败')).rejects.toThrow('quota');
    const first = log.append('第一条');
    const snapshot = log.list();
    const clear = log.clear();
    const last = log.append('最后一条');
    await Promise.all([failure, first, clear, last]);
    expect((await snapshot).map(row => row.event)).toEqual(['第一条']);
    expect((await log.list()).map(row => row.event)).toEqual(['最后一条']);
  });

  it('按 UTF-8 JSON 实际字节淘汰，超长单条仍保留最新事件', async () => {
    const { log, store } = memory();
    const detail = '中文🙂"\\'.repeat(600);
    for (let i = 0; i < 45; i++) await log.append(String(i), detail);
    const rows = await log.list();
    expect(rows.length).toBeLessThan(45);
    expect(rows.map(row => row.event)).toEqual(rows.map((_, i) => String(45 - rows.length + i)));
    await log.append('最新', '🙂'.repeat(150000));
    const last = (await log.list()).at(-1)!;
    expect(last.event).toBe('最新');
    expect(last.detail).toMatch(/…$/);
    for (const [items] of store.set.mock.calls) {
      expect(Buffer.byteLength(JSON.stringify(items))).toBeLessThanOrEqual(256 * 1024);
    }
  });

  it('敏感信息在写入前移除，包括事件名、网址、认证信息和个人信息', async () => {
    const { store, log } = memory();
    for (const secret of [
      'https://example.invalid/private?key=private', 'Bearer private', 'sk-private',
      '{"apiKey":"private"}', 'Authorization: Basic private', 'Cookie: a=1; b=private',
      'access_token=private', 'key=private', 'API Key private', 'private@example.invalid',
      '学号：private', '题干:private', 'answer="private"', '13812345678',
    ]) {
      await log.append('错误 ' + secret, 'HTTP 401 ' + secret);
    }
    const persisted = JSON.stringify(store.set.mock.calls);
    expect(persisted).not.toMatch(/private|13812345678|example\.invalid/);
    expect(persisted).toContain('HTTP 401');
  });

  it('兼容损坏数据，读取时再次脱敏并剔除额外字段', async () => {
    const { log, data } = memory();
    data.diagnostics = 'bad';
    expect(await log.list()).toEqual([]);
    data.diagnostics = [null, {}, { time: NaN, event: 'x', detail: '' },
      { time: 123, event: '测试', detail: 'Bearer private', apiKey: 'private' }];
    const rows = await log.list();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain('private');
    expect(Object.keys(rows[0]).sort()).toEqual(['detail', 'event', 'time']);
  });
});

describe('设置页测试版日志（离线）', () => {
  const rows = [
    { time: 1000, event: '旧事件', detail: 'HTTP 401' },
    { time: 2000, event: '新事件', detail: '<b>原样显示</b>' },
  ];
  const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));
  const button = (id: string) => document.getElementById(id) as HTMLButtonElement;
  let win: Window;
  beforeEach(async () => {
    vi.resetModules();
    send.mockReset().mockResolvedValue({ entries: rows });
    win = new Window({ settings: { disableJavaScriptEvaluation: true, disableJavaScriptFileLoading: true } });
    vi.stubGlobal('window', win);
    vi.stubGlobal('document', win.document);
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('offline'); }));
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
      observe() { this.callback([{ isIntersecting: true }]); }
      disconnect() {}
    });
    const html = readFileSync('entrypoints/options/index.html', 'utf8');
    document.body.innerHTML = html.split('<body>')[1].split('</body>')[0].replace(/<script.*?<\/script>|<img[^>]*>/g, '');
    await import('../entrypoints/options/main');
    await flush();
  });
  afterEach(() => {
    win.close();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('显示容量、最新记录优先，按纯文本渲染日志', () => {
    expect(document.querySelector('a[href="#sec-diagnostics"]')).toBeTruthy();
    expect(document.getElementById('sec-diagnostics')?.textContent).toMatch(/500.*256\s*KiB/);
    expect(send).toHaveBeenCalledWith('DIAGNOSTICS', 'list');
    const list = document.getElementById('diagnostics-list')!;
    expect(list.firstElementChild?.textContent).toContain('新事件');
    expect(list.textContent).toContain('<b>原样显示</b>');
    expect(list.querySelector('b')).toBeNull();
  });

  it('深浅两种模式使用设置页对应的背景和文字颜色', () => {
    const style = document.createElement('style');
    style.textContent = readFileSync('entrypoints/options/styles.css', 'utf8');
    document.head.append(style);
    const list = win.document.getElementById('diagnostics-list')!;
    const event = list.querySelector('strong')!;
    const colors = () => [win.getComputedStyle(list).backgroundColor, win.getComputedStyle(event).color];
    expect(document.documentElement.dataset.theme).toBe('dark');
    const dark = colors();
    document.documentElement.dataset.theme = 'light';
    const light = colors();
    expect(dark[0]).not.toBe(light[0]);
    expect(dark[1]).not.toBe(light[1]);
    for (const [bg, text] of [light, dark]) {
      expect(bg).toBeTruthy();
      expect(text).toBeTruthy();
      expect(bg).not.toBe(text);
    }
  });

  it('原配置导出仅含设置，不混入日志或发送额外消息', async () => {
    const writeText = vi.fn();
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    button('export').click();
    await flush();
    const text = (document.getElementById('cfg') as HTMLTextAreaElement).value;
    expect(JSON.parse(text)).toEqual({ ...DEFAULT_SETTINGS, apiKey: 'settings-only' });
    expect(writeText).toHaveBeenCalledWith(text);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('刷新报错可重试，清空需确认，清空后不能导出', async () => {
    expect(button('diagnostics-refresh')).toBeTruthy();
    send.mockRejectedValueOnce(new Error('private'));
    button('diagnostics-refresh').click();
    await flush();
    expect(button('diagnostics-refresh').disabled).toBe(false);
    expect(document.getElementById('diagnostics-status')?.textContent).toContain('失败');
    expect(document.body.textContent).not.toContain('private');
    button('diagnostics-refresh').click();
    await flush();
    expect(send).toHaveBeenCalledTimes(3);
    const confirm = vi.fn(() => false);
    Object.defineProperty(win, 'confirm', { value: confirm });
    button('diagnostics-clear').click();
    expect(send).not.toHaveBeenCalledWith('DIAGNOSTICS', 'clear');
    confirm.mockReturnValue(true);
    send.mockResolvedValueOnce({ entries: [] });
    button('diagnostics-clear').click();
    await flush();
    expect(send).toHaveBeenLastCalledWith('DIAGNOSTICS', 'clear');
    expect(document.getElementById('diagnostics-list')?.textContent).not.toContain('旧事件');
    expect(button('diagnostics-export').disabled).toBe(true);
  });

  it('导出所见日志快照，不读取设置文本或发起真实下载', async () => {
    expect(button('diagnostics-export')).toBeTruthy();
    const capture = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:offline');
    const click = vi.spyOn(win.HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    button('diagnostics-export').click();
    expect(click).toHaveBeenCalledOnce();
    const blob = capture.mock.calls[0][0] as Blob;
    expect(JSON.parse(await blob.text())).toEqual([...rows].reverse());
    expect(send).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
  });
});
