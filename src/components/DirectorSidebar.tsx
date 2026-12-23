'use client';

import { useState, useEffect, useCallback } from 'react';
import type { DirectorState } from '@/types/story';
import { toDisplayEntries, toDisplayList } from '@/lib/director-display';

interface DirectorSidebarProps {
  storyId: string;
  isOpen: boolean;
  onToggle: () => void;
}

export default function DirectorSidebar({ storyId, isOpen, onToggle }: DirectorSidebarProps) {
  const [state, setState] = useState<DirectorState | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editValue, setEditValue] = useState('');
  const [editSection, setEditSection] = useState<'characterStates' | 'worldVariables' | null>(null);

  const [addingSection, setAddingSection] = useState<'characterStates' | 'worldVariables' | null>(null);
  const [newKey, setNewKey] = useState('');
  const [newValue, setNewValue] = useState('');

  const loadState = useCallback(async () => {
    if (!isOpen) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/stories/${storyId}/director`);
      let data: any = null;
      try {
        data = await res.json();
      } catch {
        /* 非 JSON 响应（网关错误等） */
      }
      if (res.ok && data?.success && data.state) {
        setState(data.state);
      } else {
        const message =
          data?.error ||
          (res.status === 401
            ? '请先登录后再使用导演模式'
            : res.status === 403
              ? '当前账号无权查看该故事的导演状态'
              : `加载导演状态失败（HTTP ${res.status}）`);
        setError(message);
      }
    } catch (e) {
      console.error('DirectorSidebar loadState error:', e);
      setError('无法连接服务器，请检查网络或登录状态后重试');
    } finally {
      setLoading(false);
    }
  }, [storyId, isOpen]);

  useEffect(() => { loadState(); }, [loadState]);

  /**
   * 静默重读状态（不清空错误提示、不显示加载态）：
   * 用于 PATCH 失败后同步服务端状态，同时保留本次保存失败的原因。
   */
  const reloadStateQuietly = useCallback(async () => {
    try {
      const res = await fetch(`/api/stories/${storyId}/director`);
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success && data.state) setState(data.state);
    } catch {
      /* 静默：错误提示已由 patchState 设置 */
    }
  }, [storyId]);

  /**
   * 统一提交入口：显式处理 HTTP 错误并在失败时重新拉取状态，
   * 避免“点了没反应但页面不报错”的静默失败。
   */
  const patchState = useCallback(
    async (update: Record<string, unknown>): Promise<boolean> => {
      try {
        const res = await fetch(`/api/stories/${storyId}/director`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(update),
        });
        let data: any = null;
        try {
          data = await res.json();
        } catch {
          /* 非 JSON 响应 */
        }
        if (res.ok && data?.success && data.state) {
          setState(data.state);
          setError(null);
          return true;
        }
        const message =
          data?.error ||
          (res.status === 401
            ? '请先登录后再修改导演状态'
            : res.status === 403
              ? '当前账号无权修改该故事的导演状态（需故事作者）'
              : `保存失败（HTTP ${res.status}）`);
        setError(message);
        await reloadStateQuietly();
        return false;
      } catch (e) {
        console.error('DirectorSidebar patchState error:', e);
        setError('保存失败：无法连接服务器');
        return false;
      }
    },
    [storyId, reloadStateQuietly],
  );

  const handleSave = async (section: 'characterStates' | 'worldVariables', key: string, value: string) => {
    if (!state) return;
    const update: Record<string, any> = { [section]: { ...state[section], [key]: value } };
    await patchState(update);
    setEditingKey(null);
    setEditSection(null);
  };

  const handleAdd = async (section: 'characterStates' | 'worldVariables') => {
    if (!newKey.trim() || !state) return;
    const update: Record<string, any> = { [section]: { ...state[section], [newKey.trim()]: newValue.trim() || '' } };
    await patchState(update);
    setNewKey('');
    setNewValue('');
    setAddingSection(null);
  };

  const handleDelete = async (section: 'characterStates' | 'worldVariables', key: string) => {
    if (!state) return;
    const copy = { ...state[section] };
    delete copy[key];
    // replaceSection：让后端整体替换该 section，否则合并语义会保留被删的键。
    // copy 来自完整 state（含内部键），因此替换不会误删 scene_state。
    await patchState({ [section]: copy, replaceSection: section });
  };

  const startEdit = (section: 'characterStates' | 'worldVariables', key: string, value: string) => {
    setEditingKey(key);
    setEditSection(section);
    setEditValue(value);
  };

  // 展示层统一清洗：过滤内部键 + 非字符串值序列化，避免 React 渲染对象崩溃。
  // 注意：提交仍使用完整 state[section]（见 handleSave/handleDelete），不会丢内部键。
  const visibleCharacterStates = state ? toDisplayEntries(state.characterStates) : undefined;
  const visibleWorldVariables = state
    ? toDisplayEntries(state.worldVariables, { filterInternalKeys: true })
    : undefined;
  const visibleConstraints = state ? toDisplayList(state.activeConstraints) : [];

  const content = (
    <div className="flex flex-col h-full">
      <div className="px-5 py-4 border-b border-[var(--border)] flex items-center justify-between">
        <h3 className="text-base font-semibold text-[var(--ink)] tracking-wide">导演模式</h3>
        <button
          onClick={onToggle}
          className="text-[var(--muted)] hover:text-[var(--ink)] text-xl leading-none w-7 h-7 flex items-center justify-center rounded-full hover:bg-[var(--paper-dark)] transition-colors"
        >
          &times;
        </button>
      </div>

      {error && (
        <div className="mx-4 mt-3 flex items-start gap-2 rounded-lg border border-[var(--accent)]/30 bg-[var(--accent)]/10 px-3 py-2 text-xs text-[var(--accent)]">
          <span className="flex-1 whitespace-pre-wrap">{error}</span>
          <button
            onClick={loadState}
            className="shrink-0 rounded border border-[var(--accent)]/30 px-2 py-0.5 hover:bg-[var(--accent)]/10"
          >
            重试
          </button>
        </div>
      )}

      <div className="flex-1 overflow-y-auto p-4 space-y-5">
        {loading ? (
          <div className="text-center py-8 text-[var(--muted)] text-sm">加载中...</div>
        ) : !state ? (
          <div className="text-center py-8 text-[var(--muted)] text-sm">
            {error ? '无法加载导演状态，请重试或检查登录状态' : '暂无导演状态'}
          </div>
        ) : (
          <>
            <SectionBlock
              title="角色状态"
              entries={visibleCharacterStates}
              section="characterStates"
              editingKey={editingKey}
              editSection={editSection}
              editValue={editValue}
              onStartEdit={startEdit}
              onSave={handleSave}
              onAdd={handleAdd}
              onDelete={handleDelete}
              onCancel={() => { setEditingKey(null); setEditSection(null); }}
              onUpdateValue={setEditValue}
              addingSection={addingSection}
              newKey={newKey}
              newValue={newValue}
              onSetNewKey={setNewKey}
              onSetNewValue={setNewValue}
              onSetAddingSection={setAddingSection}
            />

            <SectionBlock
              title="世界变量"
              // 过滤内部状态（scene_state / narrative_states_*），并把非字符串值序列化，
              // 避免 React 直接渲染对象导致“Objects are not valid as a React child”。
              entries={visibleWorldVariables}
              section="worldVariables"
              editingKey={editingKey}
              editSection={editSection}
              editValue={editValue}
              onStartEdit={startEdit}
              onSave={handleSave}
              onAdd={handleAdd}
              onDelete={handleDelete}
              onCancel={() => { setEditingKey(null); setEditSection(null); }}
              onUpdateValue={setEditValue}
              addingSection={addingSection}
              newKey={newKey}
              newValue={newValue}
              onSetNewKey={setNewKey}
              onSetNewValue={setNewValue}
              onSetAddingSection={setAddingSection}
            />

            {visibleConstraints.length > 0 && (
              <div>
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs font-medium text-[var(--muted)] tracking-wider">活跃约束</span>
                </div>
                <div className="space-y-1">
                  {visibleConstraints.map((c, i) => (
                    <div
                      key={i}
                      className="text-xs text-[var(--gold)] bg-[var(--gold)]/10 border border-[var(--gold)]/20 rounded px-2.5 py-1.5"
                    >
                      {c}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );

  return (
    <>
      {isOpen && (
        <div
          className="fixed inset-0 z-30 flex items-end justify-center lg:items-center bg-black/30"
          onClick={onToggle}
        >
          <div
            className="relative bg-[var(--paper)] shadow-2xl overflow-hidden flex flex-col
              w-full max-h-[60vh] rounded-t-2xl border-t border-[var(--border)]
              lg:w-[480px] lg:max-h-[80vh] lg:rounded-2xl lg:border lg:border-[var(--border)]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex justify-center pt-2 pb-1 lg:hidden">
              <div className="w-10 h-1 rounded-full bg-[var(--border)]" />
            </div>
            {content}
          </div>
        </div>
      )}
    </>
  );
}

function SectionBlock({
  title, entries, section, editingKey, editSection, editValue,
  onStartEdit, onSave, onAdd, onDelete, onCancel, onUpdateValue,
  addingSection, newKey, newValue, onSetNewKey, onSetNewValue, onSetAddingSection,
}: {
  title: string; entries: Record<string, string> | undefined;
  section: 'characterStates' | 'worldVariables';
  editingKey: string | null; editSection: string | null; editValue: string;
  onStartEdit: (s: any, k: string, v: string) => void;
  onSave: (s: any, k: string, v: string) => void;
  onAdd: (s: any) => void;
  onDelete: (s: any, k: string) => void;
  onCancel: () => void;
  onUpdateValue: (v: string) => void;
  addingSection: string | null;
  newKey: string; newValue: string;
  onSetNewKey: (v: string) => void;
  onSetNewValue: (v: string) => void;
  onSetAddingSection: (v: 'characterStates' | 'worldVariables' | null) => void;
}) {
  const keys = entries ? Object.keys(entries) : [];

  const inputClass =
    'w-full text-sm bg-white border border-[var(--border)] text-[var(--ink)] placeholder-[var(--muted)] px-2.5 py-1.5 rounded-md focus:outline-none focus:ring-2 focus:ring-[var(--gold)]/40 focus:border-transparent';

  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <span className="text-xs font-medium text-[var(--muted)] tracking-wider">
          {title} <span className="opacity-60">({keys.length})</span>
        </span>
        <button
          onClick={() => { onSetAddingSection(section as 'characterStates' | 'worldVariables'); onSetNewKey(''); onSetNewValue(''); }}
          className="text-xs text-[var(--gold)] hover:text-[var(--gold-light)] font-medium"
        >
          + 添加
        </button>
      </div>

      {keys.length === 0 ? (
        <p className="text-xs text-[var(--muted)]/70 italic">暂无数据</p>
      ) : (
        <div className="space-y-1">
          {keys.map(key => {
            const isEditing = editingKey === key && editSection === section;
            return (
              <div
                key={key}
                className="group flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-[var(--paper-dark)] transition-colors"
              >
                <span className="text-xs text-[var(--muted)] font-mono truncate max-w-[90px]" title={key}>
                  {key}
                </span>
                <span className="text-[var(--muted)]/60 text-xs">:</span>
                {isEditing ? (
                  <div className="flex-1 flex items-center gap-1">
                    <input
                      value={editValue}
                      onChange={e => onUpdateValue(e.target.value)}
                      className={inputClass}
                      autoFocus
                      onKeyDown={e => {
                        if (e.key === 'Enter') onSave(section, key, editValue);
                        if (e.key === 'Escape') onCancel();
                      }}
                    />
                    <button onClick={() => onSave(section, key, editValue)} className="text-[var(--jade)] text-xs px-1">✓</button>
                    <button onClick={onCancel} className="text-[var(--muted)] text-xs px-1">✕</button>
                  </div>
                ) : (
                  <>
                    <span className="flex-1 text-xs text-[var(--ink)] truncate">{entries![key]}</span>
                    <div className="flex items-center gap-1 opacity-100 lg:opacity-0 lg:group-hover:opacity-100 transition-opacity">
                      <button
                        onClick={() => onStartEdit(section, key, entries![key])}
                        className="text-[var(--muted)] hover:text-[var(--ink)] text-[11px] px-1"
                        title="编辑"
                      >
                        编辑
                      </button>
                      <button
                        onClick={() => onDelete(section, key)}
                        className="text-[var(--muted)] hover:text-[var(--accent)] text-[11px] px-1"
                        title="删除"
                      >
                        删除
                      </button>
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}

      {addingSection === section && (
        <div className="mt-3 space-y-2 border-t border-[var(--border)] pt-3">
          <input
            value={newKey}
            onChange={e => onSetNewKey(e.target.value)}
            placeholder={section === 'characterStates' ? '角色名' : '变量名'}
            className={inputClass}
            autoFocus
            onKeyDown={e => { if (e.key === 'Escape') onSetAddingSection(null); }}
          />
          <input
            value={newValue}
            onChange={e => onSetNewValue(e.target.value)}
            placeholder="值"
            className={inputClass}
            onKeyDown={e => {
              if (e.key === 'Enter' && newKey.trim()) { onAdd(section); }
              if (e.key === 'Escape') onSetAddingSection(null);
            }}
          />
          <div className="flex gap-2">
            <button
              onClick={() => { if (newKey.trim()) onAdd(section); }}
              className="text-xs px-3 py-1 rounded-md bg-[var(--gold)]/10 text-[var(--gold)] border border-[var(--gold)]/30 hover:bg-[var(--gold)]/20"
            >
              确认
            </button>
            <button
              onClick={() => onSetAddingSection(null)}
              className="text-xs px-3 py-1 rounded-md text-[var(--muted)] hover:text-[var(--ink)] hover:bg-[var(--paper-dark)]"
            >
              取消
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
