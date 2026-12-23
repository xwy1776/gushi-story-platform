/**
 * 时间线抽取（纯函数，启发式）
 *
 * 背景：续写/分叉/段落编辑原先不写 `StorySegment.timeline`，导致新段落
 * 不出现在时间轴。本模块从正文中识别「年份 / 季节 / 叙事时间 / 时代 / 描述」，
 * 由 `timeline-writer.ts` 在续写后处理中写入段落；识别不到则保持为空
 * （时间轴以段落标题占位，不影响正文）。
 *
 * 设计取舍：
 *   - 只做低风险启发式，不额外调用 LLM（避免冻结期增加生成成本）；
 *   - 年份只接受 3–4 位阿拉伯数字或 ≥100 的中文数字（避免把“三年”当公元 3 年）；
 *   - 中文纪年（如“武德九年”）保留在 narrativeTime 中，不强行换算公元年份；
 *   - 识别结果只作为时间轴提示，不参与一致性硬校验。
 */

export interface ExtractedTimeline {
  /** 时代（如“唐”），正文未写时由调用方用故事时代兜底 */
  era?: string;
  /** 公元年份（仅在可确定时给出） */
  year?: number;
  /** 季节：春 / 夏 / 秋 / 冬 */
  season?: string;
  /** 叙事时间短语（如“武德九年六月初四 清晨”） */
  narrativeTime?: string;
  /** 事件描述（正文首句，截断） */
  description?: string;
}

const CN_DIGITS: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4,
  五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};
const CN_UNITS: Record<string, number> = { 十: 10, 百: 100, 千: 1000 };

/**
 * 中文数字转整数（支持 六百二十六 / 一九四九 / 二〇二六 这类写法）。
 * 无法解析返回 null。
 */
export function chineseNumberToInt(input: string): number | null {
  const s = (input || '').trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return parseInt(s, 10);

  // 无单位：按位拼接（一九四九 → 1949，二〇二六 → 2026）
  if (!/[十百千]/.test(s)) {
    let value = 0;
    for (const ch of s) {
      const digit = CN_DIGITS[ch];
      if (digit === undefined) return null;
      value = value * 10 + digit;
    }
    return value > 0 ? value : null;
  }

  let total = 0;
  let section = 0;
  let number = 0;

  for (const ch of s) {
    if (ch in CN_DIGITS) {
      number = CN_DIGITS[ch];
    } else if (ch in CN_UNITS) {
      const unit = CN_UNITS[ch];
      if (number === 0) number = 1;
      section += number * unit;
      number = 0;
    } else {
      return null;
    }
  }
  total = section + number;
  return total > 0 ? total : null;
}

const ERA_KEYWORDS: Array<[RegExp, string]> = [
  [/唐(?:朝|代)|大唐/, '唐'],
  [/隋(?:朝|代)/, '隋'],
  [/汉(?:朝|代)|大汉/, '汉'],
  [/秦(?:朝|代)/, '秦'],
  [/宋(?:朝|代)|大宋/, '宋'],
  [/元(?:朝|代)|大元/, '元'],
  [/明(?:朝|代)|大明/, '明'],
  [/清(?:朝|代)|大清/, '清'],
  [/三国/, '三国'],
];

const SEASON_RULES: Array<[RegExp, string]> = [
  [/(初春|早春|阳春|暮春|晚春|春(?:季|天|日|夜|月|时))/, '春'],
  [/(初夏|盛夏|仲夏|夏(?:季|天|日|夜|月|时))/, '夏'],
  [/(初秋|深秋|仲秋|暮秋|秋(?:季|天|日|夜|月|时))/, '秋'],
  [/(初冬|寒冬|隆冬|冬(?:季|天|日|夜|月|时))/, '冬'],
];

const TIME_OF_DAY = /(清晨|黎明|拂晓|正午|午后|黄昏|傍晚|深夜|夜里|当夜|入夜|天亮|次日|翌日)/;

/** 尝试识别公元年份 */
function extractYear(text: string): number | undefined {
  // 阿拉伯数字：公元626年 / 626 年 / 1949年（3–4 位）
  const arabic = /(?:公元|西元)?\s*(\d{3,4})\s*年/.exec(text);
  if (arabic) {
    const year = parseInt(arabic[1], 10);
    if (year >= 100 && year <= 9999) return year;
  }
  // 中文数字：六百二十六年 / 一九四九年 / 二〇二六年（≥100 才认作公元年份）
  const chinese = /([零〇一二三四五六七八九十百千两]{2,8})年/.exec(text);
  if (chinese) {
    const year = chineseNumberToInt(chinese[1]);
    if (year !== null && year >= 100 && year <= 9999) return year;
  }
  return undefined;
}

function extractSeason(text: string): string | undefined {
  for (const [pattern, season] of SEASON_RULES) {
    if (pattern.test(text)) return season;
  }
  // 裸季节字：仅在句子停顿/结尾处（如“公元626年夏，…”），避免“春风”等比喻误判
  const bare = /([春夏秋冬])(?=[，。；、！？\s]|$)/.exec(text);
  if (bare) return bare[1];
  return undefined;
}

function extractNarrativeTime(text: string): string | undefined {
  // 优先：含年份前缀的中文纪年（武德九年六月初四 / 公元626年六月初四）
  const withEraYear = /([零〇一二三四五六七八九十百千两\d]{1,6}年[初十廿一二三四五六七八九十\d]{1,3}月(?:[初十廿一二三四五六七八九十\d]{1,3}[日号]?)?(?:[的之]?(?:清晨|黎明|拂晓|正午|午后|黄昏|傍晚|深夜|夜里|当夜|入夜))?)/.exec(text);
  if (withEraYear) return withEraYear[1].trim();

  // 其次：月/日短语（六月初四 / 三月）
  const monthDay = /([初十廿一二三四五六七八九十\d]{1,3}月(?:[初十廿一二三四五六七八九十\d]{1,3}[日号]?)?(?:[的之]?(?:清晨|黎明|拂晓|正午|午后|黄昏|傍晚|深夜|夜里|当夜|入夜))?)/.exec(text);
  if (monthDay) return monthDay[1].trim();

  // 再次：第N日 / 次日 / 时间词
  const day = /(第[一二三四五六七八九十百零〇两\d]{1,3}[日天夜](?:[的之]?(?:清晨|黎明|拂晓|正午|午后|黄昏|傍晚|深夜|夜里))?)/.exec(text);
  if (day) return day[1].trim();

  const tod = TIME_OF_DAY.exec(text);
  if (tod) return tod[1];
  return undefined;
}

function extractEra(text: string): string | undefined {
  for (const [pattern, era] of ERA_KEYWORDS) {
    if (pattern.test(text)) return era;
  }
  return undefined;
}

/**
 * 从正文中抽取时间线信息。
 * 全部字段都识别不到时返回 null（调用方不写 timeline）。
 */
export function extractTimelineFromText(content: string, storyEra?: string | null): ExtractedTimeline | null {
  const text = (content || '').replace(/\s+/g, ' ').trim();
  if (!text) return null;

  const year = extractYear(text);
  const season = extractSeason(text);
  const narrativeTime = extractNarrativeTime(text);
  const era = extractEra(text) || (storyEra ? storyEra.trim() : undefined);

  // 至少要有年份 / 季节 / 叙事时间之一，否则不写时间轴（避免污染）
  if (year === undefined && season === undefined && narrativeTime === undefined) return null;

  const description = text.slice(0, 80) + (text.length > 80 ? '…' : '');
  const result: ExtractedTimeline = {};
  if (era) result.era = era;
  if (year !== undefined) result.year = year;
  if (season) result.season = season;
  if (narrativeTime) result.narrativeTime = narrativeTime;
  result.description = description;
  return result;
}

// ── 时间线数据清洗 / 输入校验（纯函数，供写入端与段落编辑接口复用） ──

export interface TimelineRecord {
  era?: string;
  year?: number;
  season?: string;
  narrativeTime?: string;
  description?: string;
}

/** 清洗时间线字段：去空白、截断、丢弃空值；全空返回 null */
export function cleanTimeline(input: TimelineRecord): TimelineRecord | null {
  const out: TimelineRecord = {};
  if (input.era && input.era.trim()) out.era = input.era.trim().slice(0, 40);
  if (typeof input.year === 'number' && Number.isFinite(input.year)) out.year = Math.trunc(input.year);
  if (input.season && input.season.trim()) out.season = input.season.trim().slice(0, 10);
  if (input.narrativeTime && input.narrativeTime.trim()) out.narrativeTime = input.narrativeTime.trim().slice(0, 80);
  if (input.description && input.description.trim()) out.description = input.description.trim().slice(0, 200);
  if (Object.keys(out).length === 0) return null;
  return out;
}

export interface NormalizedTimelineInput {
  ok: true;
  /** null 表示清空 timeline */
  value: TimelineRecord | null;
}
export interface InvalidTimelineInput {
  ok: false;
  error: string;
}

/**
 * 校验 PATCH 请求里的 timeline 字段（供段落编辑接口使用）。
 * 允许 null（清空）或包含 era/year/season/narrativeTime/description 的对象。
 */
export function normalizeTimelineInput(input: unknown): NormalizedTimelineInput | InvalidTimelineInput {
  if (input === null) return { ok: true, value: null };
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'timeline 必须是对象或 null' };
  }
  const raw = input as Record<string, unknown>;
  const out: TimelineRecord = {};

  if (raw.era !== undefined) {
    if (typeof raw.era !== 'string' || raw.era.trim().length > 40) return { ok: false, error: 'timeline.era 必须是 ≤40 字符的字符串' };
    out.era = raw.era.trim();
  }
  if (raw.year !== undefined) {
    const n = typeof raw.year === 'string' ? Number(raw.year) : raw.year;
    if (typeof n !== 'number' || !Number.isFinite(n) || !Number.isInteger(n) || n < -9999 || n > 9999) {
      return { ok: false, error: 'timeline.year 必须是 -9999–9999 的整数' };
    }
    out.year = n;
  }
  if (raw.season !== undefined) {
    if (typeof raw.season !== 'string' || raw.season.trim().length > 10) return { ok: false, error: 'timeline.season 必须是 ≤10 字符的字符串' };
    out.season = raw.season.trim();
  }
  if (raw.narrativeTime !== undefined) {
    if (typeof raw.narrativeTime !== 'string' || raw.narrativeTime.trim().length > 80) return { ok: false, error: 'timeline.narrativeTime 必须是 ≤80 字符的字符串' };
    out.narrativeTime = raw.narrativeTime.trim();
  }
  if (raw.description !== undefined) {
    if (typeof raw.description !== 'string' || raw.description.trim().length > 200) return { ok: false, error: 'timeline.description 必须是 ≤200 字符的字符串' };
    out.description = raw.description.trim();
  }

  return { ok: true, value: cleanTimeline(out) };
}
