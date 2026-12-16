import { storage } from '#imports';
import { sameApiEndpoint, sanitizeSettings } from './settingsSanitize';
import { DEFAULT_SETTINGS, type Settings } from './types/settings';

/** 设置项：带默认值兜底，读取时与默认值合并，防止旧数据缺字段 */
export const settingsItem = storage.defineItem<Settings>('local:settings', {
  fallback: DEFAULT_SETTINGS,
});

export async function getSettings(): Promise<Settings> {
  const saved = await settingsItem.getValue();
  return { ...DEFAULT_SETTINGS, ...saved };
}

export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const result = sanitizeSettings(patch);
  if (!result.ok) throw new Error(result.error);
  const current = await getSettings();
  const next = { ...current, ...result.patch };
  if (result.patch.apiBase !== undefined && result.patch.apiKey === undefined &&
      !sameApiEndpoint(current.apiBase, next.apiBase)) {
    next.apiKey = '';
  }
  if (!next.apiBase && next.apiKey) throw new Error('请同时填写 API 地址');
  // 局部导入只提供一个边界时也要与已保存的另一端保持一致。
  if (next.minGapMs > next.maxGapMs) next.minGapMs = next.maxGapMs;
  await settingsItem.setValue(next);
  return next;
}
