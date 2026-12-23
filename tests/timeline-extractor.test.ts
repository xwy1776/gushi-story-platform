/**
 * timeline-extractor / normalizeTimelineInput 单元测试
 *
 * 验收口径：能从正文识别常见年份/季节/叙事时间；不把“三年后”误判为公元 3 年；
 * 中文年份（一九四九 / 六百二十六）正确转换；段落编辑输入校验覆盖合法/非法值。
 */
import { describe, it, expect } from 'vitest';
import {
  chineseNumberToInt,
  extractTimelineFromText,
  normalizeTimelineInput,
} from '@/lib/timeline-extractor';

describe('chineseNumberToInt', () => {
  it('常规写法', () => {
    expect(chineseNumberToInt('六百二十六')).toBe(626);
    expect(chineseNumberToInt('一九四九')).toBe(1949);
    expect(chineseNumberToInt('二〇二六')).toBe(2026);
    expect(chineseNumberToInt('十二')).toBe(12);
    expect(chineseNumberToInt('9')).toBe(9);
  });

  it('无法解析返回 null', () => {
    expect(chineseNumberToInt('武德')).toBeNull();
    expect(chineseNumberToInt('')).toBeNull();
  });
});

describe('extractTimelineFromText', () => {
  it('阿拉伯年份 + 季节 + 叙事时间', () => {
    const r = extractTimelineFromText('公元626年夏，六月初四清晨，李世民率众入宫。', '唐');
    expect(r).not.toBeNull();
    expect(r!.year).toBe(626);
    expect(r!.season).toBe('夏');
    expect(r!.era).toBe('唐');
    expect(r!.narrativeTime).toContain('六月初四');
    expect(r!.description).toContain('626');
  });

  it('中文年份转换', () => {
    expect(extractTimelineFromText('六百二十六年秋，天下大定。')!.year).toBe(626);
    expect(extractTimelineFromText('一九四九年冬，城头变换大王旗。')!.year).toBe(1949);
  });

  it('中文纪年不强行换算公元年，但保留叙事时间', () => {
    const r = extractTimelineFromText('武德九年六月初四，玄武门内血雨腥风。', '唐');
    expect(r).not.toBeNull();
    expect(r!.year).toBeUndefined();
    expect(r!.narrativeTime).toContain('九年六月初四');
    expect(r!.era).toBe('唐');
  });

  it('“三年后”不误判为公元 3 年', () => {
    const r = extractTimelineFromText('三年后，荆轲再次来到易水边。');
    // 只有“三年后”时不应产生 year；如无其他时间线索则整体为 null
    expect(r?.year).toBeUndefined();
  });

  it('初春/清晨可识别', () => {
    const r = extractTimelineFromText('初春的清晨，江面薄雾未散。');
    expect(r!.season).toBe('春');
    expect(r!.narrativeTime).toContain('清晨');
  });

  it('无时间信息返回 null', () => {
    expect(extractTimelineFromText('他握紧了剑柄，没有说话。')).toBeNull();
    expect(extractTimelineFromText('')).toBeNull();
  });

  it('era 缺省用故事时代兜底', () => {
    const r = extractTimelineFromText('盛夏，知了声声。', '唐');
    expect(r!.era).toBe('唐');
    expect(r!.season).toBe('夏');
  });

  it('描述截断到 80 字加省略号', () => {
    const long = '公元626年夏。' + '很长的正文'.repeat(40);
    const r = extractTimelineFromText(long)!;
    expect(r.description!.length).toBeLessThanOrEqual(81);
  });
});

describe('normalizeTimelineInput', () => {
  it('合法对象', () => {
    const r = normalizeTimelineInput({ era: '唐', year: 626, season: '夏', narrativeTime: '六月初四', description: '玄武门' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value).toEqual({ era: '唐', year: 626, season: '夏', narrativeTime: '六月初四', description: '玄武门' });
    }
  });

  it('空字段被清洗为 null（表示清空）', () => {
    const r = normalizeTimelineInput({});
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toBeNull();
  });

  it('null 表示清空', () => {
    const r = normalizeTimelineInput(null);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toBeNull();
  });

  it('非法输入被拒绝', () => {
    expect(normalizeTimelineInput('abc').ok).toBe(false);
    expect(normalizeTimelineInput([]).ok).toBe(false);
    expect(normalizeTimelineInput({ year: 'abc' }).ok).toBe(false);
    expect(normalizeTimelineInput({ year: 1.5 }).ok).toBe(false);
    expect(normalizeTimelineInput({ era: 'x'.repeat(41) }).ok).toBe(false);
    expect(normalizeTimelineInput({ season: 123 }).ok).toBe(false);
  });

  it('year 字符串可接受', () => {
    const r = normalizeTimelineInput({ year: '626' });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value!.year).toBe(626);
  });
});
