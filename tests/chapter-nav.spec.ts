// @vitest-environment happy-dom
import { describe, it, expect, beforeEach } from 'vitest';
import { findNextChapterTarget, getCurrentChapterTitle } from '../entrypoints/content/chapterDom';
import { clampVideoRate, detectVerificationGate, formatTime } from '../shared/videoUtils';

describe('chapterDom 章节与任务点推进测试', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('mooc2：同一节有多个任务点标签时优先切到下一个 .prev_ul li', () => {
    document.body.innerHTML = `
      <ul class="prev_ul">
        <li class="active" title="视频讲解">视频讲解</li>
        <li title="章节测验">章节测验</li>
      </ul>
      <div class="posCatalog_select posCatalog_active">
        <span class="posCatalog_name" title="1.1 导论">1.1 导论</span>
      </div>
      <div class="posCatalog_select">
        <span class="posCatalog_name" title="1.2 进阶">1.2 进阶</span>
      </div>
    `;

    expect(getCurrentChapterTitle(document)).toBe('1.1 导论');
    const next = findNextChapterTarget(document);
    expect(next).not.toBeNull();
    expect(next?.kind).toBe('tab');
    expect(next?.label).toBe('章节测验');
  });

  it('mooc2：当前标签为最后一个时，自动跳过已完成章节，直达下一个未完成章节', () => {
    document.body.innerHTML = `
      <ul class="prev_ul">
        <li>视频 1</li>
        <li class="active">视频 2</li>
      </ul>
      <div class="posCatalog_select posCatalog_active">
        <span class="posCatalog_name" title="1.1 导论">1.1 导论</span>
        <span class="icon_Completed"></span>
      </div>
      <div class="posCatalog_select">
        <span class="posCatalog_name" title="1.2 已完成章节">1.2 已完成章节</span>
        <span class="icon_Completed"></span>
      </div>
      <div class="posCatalog_select">
        <span class="posCatalog_name" title="1.3 未完成章节">1.3 未完成章节</span>
        <span class="catalog_points_yi">1</span>
      </div>
    `;

    const next = findNextChapterTarget(document);
    expect(next).not.toBeNull();
    expect(next?.kind).toBe('chapter');
    expect(next?.label).toBe('1.3 未完成章节');
  });

  it('mooc2：到达最后一节时返回 null', () => {
    document.body.innerHTML = `
      <div class="posCatalog_select posCatalog_active">
        <span class="posCatalog_name" title="2.5 总结">2.5 总结</span>
      </div>
    `;
    expect(findNextChapterTarget(document)).toBeNull();
  });

  it('mooc1：支持 .tabtags 与 .cells / .orange01 切换', () => {
    document.body.innerHTML = `
      <div class="tabtags">
        <span id="dct1" class="currents">视频</span>
      </div>
      <div class="cells currents">
        <h4><a title="第1节">第1节</a></h4>
        <span class="roundpointStudent"></span>
      </div>
      <div class="cells">
        <h4><a title="第2节">第2节</a></h4>
        <span class="roundpointStudent orange01">1</span>
      </div>
    `;

    const next = findNextChapterTarget(document);
    expect(next).not.toBeNull();
    expect(next?.kind).toBe('chapter');
    expect(next?.label).toBe('第2节');
  });
});

describe('videoUtils 纯工具与安全守卫测试', () => {
  it('formatTime 格式化秒数', () => {
    expect(formatTime(0)).toBe('00:00');
    expect(formatTime(125)).toBe('02:05');
    expect(formatTime(3665)).toBe('1:01:05');
    expect(formatTime(-5)).toBe('00:00');
  });

  it('clampVideoRate 限制倍速在 0.5 ~ 2.0 之间', () => {
    expect(clampVideoRate(0.1)).toBe(0.5);
    expect(clampVideoRate(8)).toBe(2);
    expect(clampVideoRate(1.5)).toBe(1.5);
    expect(clampVideoRate(Number.NaN)).toBe(1.5);
  });

  it('detectVerificationGate 仅探测可见的人机/人脸验证弹窗，不误判正文文本', () => {
    document.body.innerHTML = `
      <div class="chapter-content">本章讲解系统验证码与安全验证原理</div>
      <div class="cx-dialog" style="display:none">请完成人脸识别</div>
    `;
    expect(detectVerificationGate(document)).toBe(false);

    document.body.innerHTML = `
      <div class="cx-dialog" role="dialog">请完成滑块验证后继续学习</div>
    `;
    expect(detectVerificationGate(document)).toBe(true);
  });
});
