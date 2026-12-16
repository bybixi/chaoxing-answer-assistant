import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { Window } from 'happy-dom';
import { readFileSync } from 'node:fs';
import { DEFAULT_SETTINGS } from '../shared/types/settings';

const mocks = vi.hoisted(() => ({
  contains: vi.fn(), request: vi.fn(), send: vi.fn(), setValue: vi.fn(), getValue: vi.fn(),
}));
vi.mock('#imports', () => ({
  browser: { permissions: mocks },
  storage: { defineItem: () => mocks },
}));
vi.mock('../shared/messaging', () => ({ sendToBackground: mocks.send }));
vi.mock('../shared/theme', () => ({ subscribeTheme: vi.fn() }));

const old = { ...DEFAULT_SETTINGS, apiBase: 'https://old.example', apiKey: 'old', model: 'm' };
const address = 'http://localhost:8080/v1';
const field = (id: string) => document.getElementById(id) as HTMLInputElement;
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));
let win: Window;
beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  mocks.getValue.mockResolvedValue(old);
  mocks.contains.mockResolvedValue(false);
  mocks.request.mockResolvedValue(true);
  mocks.send.mockResolvedValue({ ok: true, message: '成功' });
  win = new Window({ settings: { disableJavaScriptEvaluation: true, disableCSSFileLoading: true } });
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', win.document);
  document.body.innerHTML = readFileSync('entrypoints/options/index.html', 'utf8').split('<body>')[1].split('</body>')[0];
  await import('../entrypoints/options/main');
  await flush();
  expect(field('apiKey').value).toBe('old');
});
afterEach(() => {
  win.close();
  vi.unstubAllGlobals();
});

it.each(['save', 'import', 'test'])('拒绝权限时中止 %s', async id => {
  mocks.request.mockResolvedValue(false);
  field('cfg').value = JSON.stringify({ apiBase: address, apiKey: 'new' });
  field('apiBase').value = address;
  field('apiKey').value = 'new';
  field(id).click();
  await flush();
  expect(mocks.request).toHaveBeenCalledWith({ origins: ['http://localhost/*'] });
  expect(mocks.setValue).not.toHaveBeenCalled();
  expect(mocks.send).not.toHaveBeenCalled();
  expect(field('saved').textContent).toContain('未授予');
  expect(field(id).disabled).toBe(false);
});

it('权限异常不发测试消息，已有权限不重复申请，测试未保存的配置', async () => {
  mocks.contains.mockRejectedValueOnce(new Error()).mockResolvedValue(true);
  field('test').click();
  await flush();
  expect(mocks.send).not.toHaveBeenCalled();
  expect(field('test-status').textContent).toContain('权限');
  field('apiBase').value = address;
  field('apiKey').value = 'new';
  field('test').click();
  await flush();
  expect(mocks.send).toHaveBeenCalledWith('TEST_CONNECTION', expect.objectContaining({
    apiBase: address, apiKey: 'new', model: 'm',
  }));
  expect(mocks.request).not.toHaveBeenCalled();
  expect(mocks.setValue).not.toHaveBeenCalled();
});

it('手动切换和预设均不携带原密钥，空密钥不触发测试', async () => {
  field('apiBase').value = address;
  field('test').click();
  await flush();
  expect(field('apiKey').value).toBe('');
  expect(mocks.send).not.toHaveBeenCalled();
  field('apiKey').value = 'draft';
  field('apiKey').dispatchEvent(new win.Event('input') as unknown as Event);
  document.querySelector<HTMLButtonElement>('[data-base]')!.click();
  expect(field('apiKey').value).toBe('');
});

it('只导入地址时清空旧密钥，同时修正单边间隔', async () => {
  field('cfg').value = JSON.stringify({ apiBase: address, maxGapMs: 50 });
  field('import').click();
  await flush();
  expect(mocks.setValue).toHaveBeenCalledWith({
    ...old, apiBase: address, apiKey: '', minGapMs: 50, maxGapMs: 50,
  });
  expect(field('apiKey').value).toBe('');
});

it('保存等价端点保留密钥，空数值保留旧值', async () => {
  field('apiBase').value = old.apiBase + '/v1/';
  field('minGapMs').value = '';
  field('save').click();
  await flush();
  expect(mocks.setValue).toHaveBeenCalledWith({ ...old, apiBase: old.apiBase + '/v1/' });
});

it('授权等待期间修改接口，取消旧测试并恢复按钮', async () => {
  field('test').click();
  field('apiBase').value = address;
  field('apiBase').dispatchEvent(new win.Event('input') as unknown as Event);
  await flush();
  expect(mocks.send).not.toHaveBeenCalled();
  expect(field('test').disabled).toBe(false);
});

it('导入新地址和新密钥时使用显式配对，非法地址不申请权限', async () => {
  field('cfg').value = JSON.stringify({ apiBase: 'https://*', apiKey: 'new' });
  field('import').click();
  await flush();
  expect(mocks.request).not.toHaveBeenCalled();
  expect(mocks.setValue).not.toHaveBeenCalled();
  field('cfg').value = JSON.stringify({ apiBase: address, apiKey: 'new' });
  field('import').click();
  await flush();
  expect(mocks.setValue).toHaveBeenCalledWith({ ...old, apiBase: address, apiKey: 'new' });
});
