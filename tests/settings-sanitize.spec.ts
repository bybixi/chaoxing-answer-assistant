import { describe, it, expect } from 'vitest';
import { sameApiEndpoint, sanitizeSettings, validateApiBase } from '../shared/settingsSanitize';

describe('sanitizeSettings 设置清洗与校验', () => {
  it('拒绝含通配符、凭据、查询、片段或不完整协议的地址及错误的密钥类型', () => {
    for (const apiBase of ['https://*', 'https://%2a.example', 'https://a@b',
      'https://a/v1?q', 'https://a/#x', 'http:example.org', 123]) {
      expect(sanitizeSettings({ apiBase, apiKey: 'k' }).ok).toBe(false);
    }
    expect(sanitizeSettings({ apiKey: null }).ok).toBe(false);
  });

  it('区分协议、端口和网关路径，识别等价端点', () => {
    const base = 'https://EXAMPLE.org:443/';
    expect(sameApiEndpoint(base, 'https://example.org/v1/chat/completions/')).toBe(true);
    for (const other of ['http://example.org', 'https://example.org:444', 'https://example.org/b']) {
      expect(sameApiEndpoint(base, other)).toBe(false);
    }
  });

  it('忽略继承值、空白、数组和布尔型数值，计数取整并保留合法小数', () => {
    const input = Object.assign(Object.create({ apiKey: 'inherited' }), {
      retries: true, minGapMs: [], maxGapMs: ' ', concurrency: '3.9', videoRate: 1.25, minConfidence: 0.8,
    });
    expect(sanitizeSettings(input)).toEqual({
      ok: true, clamped: true, patch: { concurrency: 3, videoRate: 1.25, minConfidence: 0.8 },
    });
  });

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
