import { describe, it, expect } from 'vitest';
import { sanitizeSettings, validateApiBase } from '../shared/settingsSanitize';

describe('sanitizeSettings 设置清洗与校验', () => {
  it('拒绝非对象配置（null / 数组 / 字符串）', () => {
    expect(sanitizeSettings(null).ok).toBe(false);
    expect(sanitizeSettings([]).ok).toBe(false);
    expect(sanitizeSettings('hello').ok).toBe(false);
  });

  it('钳制越界数值并修正 minGapMs > maxGapMs', () => {
    const res = sanitizeSettings({
      concurrency: 99,
      minConfidence: -0.5,
      minGapMs: 2000,
      maxGapMs: 500,
      thinkingEffort: 'ultra',
      unknownField: 'should-be-dropped',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.clamped).toBe(true);
    expect(res.patch.concurrency).toBe(10);
    expect(res.patch.minConfidence).toBe(0);
    expect(res.patch.minGapMs).toBe(500);
    expect(res.patch.maxGapMs).toBe(500);
    expect(res.patch.thinkingEffort).toBeUndefined();
    expect('unknownField' in res.patch).toBe(false);
  });

  it('校验 apiBase URL 协议与格式', () => {
    expect(validateApiBase('https://api.deepseek.com/v1')).toEqual({
      ok: true,
      origin: 'https://api.deepseek.com',
    });
    expect(validateApiBase('javascript:alert(1)').ok).toBe(false);
    expect(validateApiBase('not-a-url').ok).toBe(false);
  });

  it('钳制 videoRate 到 0.5~2.0 并保留合法视频开关布尔值', () => {
    const res = sanitizeSettings({
      videoRate: 16,
      videoMuted: true,
      videoAutoNext: false,
      videoAutoStart: true,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.clamped).toBe(true);
    expect(res.patch.videoRate).toBe(2);
    expect(res.patch.videoMuted).toBe(true);
    expect(res.patch.videoAutoNext).toBe(false);
    expect(res.patch.videoAutoStart).toBe(true);

    const low = sanitizeSettings({ videoRate: 0.1 });
    expect(low.ok).toBe(true);
    if (low.ok) expect(low.patch.videoRate).toBe(0.5);
  });
});
