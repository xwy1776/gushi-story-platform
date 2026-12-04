/**
 * director-display 单元测试
 *
 * 目标：导演面板的展示层不得把对象/数组直接交给 React 渲染；
 * 内部键（scene_state / narrative_states_*）不展示给用户。
 */
import { describe, it, expect } from 'vitest';
import {
  isInternalWorldVariableKey,
  toDisplayEntries,
  toDisplayList,
  toDisplayText,
} from '@/lib/director-display';

describe('toDisplayText', () => {
  it('字符串原样返回', () => {
    expect(toDisplayText('李世民已入宫')).toBe('李世民已入宫');
  });

  it('数字/布尔转字符串', () => {
    expect(toDisplayText(626)).toBe('626');
    expect(toDisplayText(false)).toBe('false');
  });

  it('null/undefined → 空串', () => {
    expect(toDisplayText(null)).toBe('');
    expect(toDisplayText(undefined)).toBe('');
  });

  it('对象/数组序列化为 JSON（可渲染）', () => {
    expect(toDisplayText({ location: '玄武门', timeOfDay: 'dawn' })).toBe(
      '{"location":"玄武门","timeOfDay":"dawn"}',
    );
    expect(toDisplayText(['李世民', '尉迟敬德'])).toBe('["李世民","尉迟敬德"]');
  });

  it('循环引用不抛错（回退 String）', () => {
    const circular: any = {};
    circular.self = circular;
    expect(() => toDisplayText(circular)).not.toThrow();
    expect(typeof toDisplayText(circular)).toBe('string');
  });
});

describe('toDisplayEntries', () => {
  it('普通对象逐项转字符串', () => {
    expect(toDisplayEntries({ a: 1, b: 'x', c: true })).toEqual({ a: '1', b: 'x', c: 'true' });
  });

  it('非对象返回空对象', () => {
    expect(toDisplayEntries(null)).toEqual({});
    expect(toDisplayEntries(undefined)).toEqual({});
    expect(toDisplayEntries('abc')).toEqual({});
    expect(toDisplayEntries(['a', 'b'])).toEqual({});
  });

  it('filterInternalKeys 过滤 scene_state 与 narrative_states_*', () => {
    const entries = {
      scene_state: { location: '玄武门' },
      narrative_states_li: { hp: 1 },
      'narrative_states_秦王府': { alert: 'high' },
      protagonist: '李世民',
      fandom_name: '隋唐演义',
    };
    expect(toDisplayEntries(entries, { filterInternalKeys: true })).toEqual({
      protagonist: '李世民',
      fandom_name: '隋唐演义',
    });
  });

  it('默认不过滤（角色状态 section 使用）', () => {
    expect(toDisplayEntries({ scene_state: { a: 1 } })).toEqual({ scene_state: '{"a":1}' });
  });
});

describe('toDisplayList', () => {
  it('数组逐项转字符串', () => {
    expect(toDisplayList(['约束A', { rule: '不能出场' }, 3])).toEqual([
      '约束A',
      '{"rule":"不能出场"}',
      '3',
    ]);
  });

  it('非数组返回空数组', () => {
    expect(toDisplayList(null)).toEqual([]);
    expect(toDisplayList('abc')).toEqual([]);
    expect(toDisplayList({ a: 1 })).toEqual([]);
  });
});

describe('isInternalWorldVariableKey', () => {
  it('识别内部键', () => {
    expect(isInternalWorldVariableKey('scene_state')).toBe(true);
    expect(isInternalWorldVariableKey('narrative_states_li')).toBe(true);
    expect(isInternalWorldVariableKey('narrative_states_秦王府')).toBe(true);
  });

  it('普通键不误伤', () => {
    expect(isInternalWorldVariableKey('fandom_name')).toBe(false);
    expect(isInternalWorldVariableKey('protagonist')).toBe(false);
  });
});
