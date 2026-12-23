/**
 * 时间线自动写入（续写 / 分叉后处理）
 *
 * 从新段落正文中抽取年份/季节/叙事时间，写入 `StorySegment.timeline`。
 * - 已有 timeline 的段落不覆盖（保护导入数据与人工维护数据）；
 * - 正文没写年份时，继承当前分支上一段的时间线年份/时代；
 * - 任何异常都只告警，不影响正文保存与接口返回。
 */

import prisma from './prisma';
import { getOrderedChain } from './chain-helpers';
import {
  extractTimelineFromText,
  cleanTimeline,
  type ExtractedTimeline,
  type TimelineRecord,
} from './timeline-extractor';

// 供段落编辑接口复用（纯函数在 timeline-extractor 中，便于单测）
export { normalizeTimelineInput } from './timeline-extractor';
export type {
  TimelineRecord,
  NormalizedTimelineInput,
  InvalidTimelineInput,
} from './timeline-extractor';

export interface ApplyTimelineParams {
  storyId: string;
  branchId: string;
  segmentId: string;
  content: string;
  /** 故事的时代字段，作为 era 兜底 */
  storyEra?: string | null;
}


/** 查找当前分支中该段落的上一段时间线（用于继承年份/时代） */
async function previousTimeline(storyId: string, branchId: string, segmentId: string): Promise<TimelineRecord | null> {
  try {
    const chain = await getOrderedChain(storyId, branchId);
    const idx = chain.findIndex(s => s.id === segmentId);
    if (idx <= 0) return null;
    const prev = (chain[idx - 1] as any)?.timeline;
    return prev && typeof prev === 'object' && !Array.isArray(prev) ? (prev as TimelineRecord) : null;
  } catch {
    return null;
  }
}

/**
 * 尝试为指定段落写入时间线。返回写入的 timeline；未写入返回 null。
 */
export async function applyTimelineFromSegmentContent(params: ApplyTimelineParams): Promise<TimelineRecord | null> {
  const { storyId, branchId, segmentId, content, storyEra } = params;
  try {
    const extracted: ExtractedTimeline | null = extractTimelineFromText(content, storyEra);
    if (!extracted) return null;

    const segment = await prisma.storySegment.findUnique({
      where: { id: segmentId },
      select: { id: true, timeline: true },
    });
    if (!segment) return null;
    if (segment.timeline) {
      // 已有数据（导入/人工维护）不覆盖
      return null;
    }

    const prev = await previousTimeline(storyId, branchId, segmentId);
    const merged: TimelineRecord = {
      era: extracted.era ?? prev?.era ?? undefined,
      year: extracted.year ?? prev?.year ?? undefined,
      season: extracted.season ?? undefined,
      narrativeTime: extracted.narrativeTime ?? undefined,
      description: extracted.description,
    };
    const timeline = cleanTimeline(merged);
    if (!timeline) return null;

    await prisma.storySegment.update({
      where: { id: segmentId },
      data: { timeline: timeline as any },
    });
    return timeline;
  } catch (e) {
    console.warn('[timeline-writer] 自动写入时间线失败（非致命）:', e);
    return null;
  }
}
