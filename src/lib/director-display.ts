/**
 * 导演模式展示层工具
 *
 * Prisma 的 Json 字段（characterStates / worldVariables / activeConstraints）
 * 理论上应为字符串/字符串数组，但历史数据或内部状态（如 scene_state 对象、
 * narrative_states_* 状态表）可能是对象/数组。React 不能直接渲染对象，
 * 否则会抛 “Objects are not valid as a React child”，导致导演面板白屏。
 *
 * 本模块把任意 Json 值安全转换为可渲染字符串，并提供内部键过滤：
 *   - scene_state：滚动场景状态（图像生成用，不在导演面板展示/编辑）
 *   - narrative_states_*：叙事状态表内部键
 *
 * 注意：只用于「展示」。编辑/删除提交仍基于完整 state，避免误删内部键。
 */

/** 不在导演面板展示的内部世界变量键 */
export const DIRECTOR_INTERNAL_WORLD_KEYS = ['scene_state'] as const;

/** 不在导演面板展示的内部世界变量前缀 */
export const DIRECTOR_INTERNAL_WORLD_KEY_PREFIXES = ['narrative_states_'] as const;

/** 判断某世界变量键是否为内部键（不展示给用户） */
export function isInternalWorldVariableKey(key: string): boolean {
  if ((DIRECTOR_INTERNAL_WORLD_KEYS as readonly string[]).includes(key)) return true;
  return DIRECTOR_INTERNAL_WORLD_KEY_PREFIXES.some(prefix => key.startsWith(prefix));
}

/** 把任意 Json 值转换为可安全渲染的字符串 */
export function toDisplayText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  if (typeof value === 'function' || typeof value === 'symbol') return String(value);
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}

/**
 * 把 Prisma Json 对象转换为「键 → 可渲染字符串」的展示用对象。
 * - 非对象（null / 字符串 / 数组）→ 返回空对象；
 * - filterInternalKeys=true 时过滤 scene_state / narrative_states_*。
 */
export function toDisplayEntries(
  entries: unknown,
  options: { filterInternalKeys?: boolean } = {},
): Record<string, string> {
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(entries as Record<string, unknown>)) {
    if (options.filterInternalKeys && isInternalWorldVariableKey(key)) continue;
    out[key] = toDisplayText(value);
  }
  return out;
}

/** 把 Json 数组转换为可渲染字符串数组（非数组 → 空数组） */
export function toDisplayList(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return values.map(toDisplayText);
}
