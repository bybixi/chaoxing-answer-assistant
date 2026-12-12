import { storage } from '#imports';
import {
  nextThemeMode,
  resolveTheme,
  THEME_LABEL,
  type ResolvedTheme,
  type ThemeMode,
} from './themeResolve';

export { nextThemeMode, resolveTheme, THEME_LABEL, type ResolvedTheme, type ThemeMode };

export const themeItem = storage.defineItem<ThemeMode>('local:theme', {
  fallback: 'system',
});

export async function getThemeMode(): Promise<ThemeMode> {
  const v = await themeItem.getValue();
  return v === 'light' || v === 'dark' || v === 'system' ? v : 'system';
}

export async function setThemeMode(mode: ThemeMode): Promise<void> {
  await themeItem.setValue(mode);
}

/**
 * 订阅主题变更（同时响应扩展 storage 变化与系统 prefers-color-scheme 变化）。
 * 返回取消订阅函数。
 */
export function subscribeTheme(
  onChange: (mode: ThemeMode, resolved: ResolvedTheme) => void,
): () => void {
  let currentMode: ThemeMode = 'system';
  let disposed = false;

  const mq =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null;

  const emit = () => {
    if (disposed) return;
    const prefersDark = Boolean(mq?.matches);
    onChange(currentMode, resolveTheme(currentMode, prefersDark));
  };

  void getThemeMode()
    .then((m) => {
      currentMode = m;
      emit();
    })
    .catch(() => {
      emit();
    });

  const unwatch = themeItem.watch((next) => {
    currentMode = next === 'light' || next === 'dark' || next === 'system' ? next : 'system';
    emit();
  });

  const onMediaChange = () => emit();
  mq?.addEventListener?.('change', onMediaChange);

  return () => {
    disposed = true;
    unwatch();
    mq?.removeEventListener?.('change', onMediaChange);
  };
}
