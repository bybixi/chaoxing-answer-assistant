import { describe, it, expect } from 'vitest';
import { nextThemeMode, resolveTheme, THEME_LABEL } from '../shared/themeResolve';

describe('themeResolve 主题解析与切换', () => {
  it('system 模式跟随操作系统深浅偏好', () => {
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
  });

  it('显式 light / dark 模式覆盖系统偏好', () => {
    expect(resolveTheme('light', true)).toBe('light');
    expect(resolveTheme('dark', false)).toBe('dark');
  });

  it('nextThemeMode 按 system -> light -> dark -> system 循环', () => {
    expect(nextThemeMode('system')).toBe('light');
    expect(nextThemeMode('light')).toBe('dark');
    expect(nextThemeMode('dark')).toBe('system');
  });

  it('包含全部主题标签', () => {
    expect(THEME_LABEL).toEqual({
      system: '跟随系统',
      light: '浅色',
      dark: '深色',
    });
  });
});
