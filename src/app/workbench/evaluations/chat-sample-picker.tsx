'use client';

import { useEffect, useRef, useState } from 'react';
import { pageSize, type ChatTurnChoice, type ImportedTurn } from '@/lib/workbench/evaluations/contracts';

const inputClass = 'rounded border bg-background px-2 py-1.5';
export function ChatSamplePicker({
  workspaceId,
  onImport,
  disabled,
  initiallyOpen,
}: {
  workspaceId: string;
  onImport(value: ImportedTurn): void;
  disabled: boolean;
  initiallyOpen: boolean;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  const [query, setQuery] = useState('');
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<{ items: ChatTurnChoice[]; nextOffset: number | null }>();
  const [selected, setSelected] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(0);
  const [includeContext, setIncludeContext] = useState(false);
  const importing = useRef(false);
  const [busy, setBusy] = useState(false);
  const endpoint =
    '/api/workbench/evaluations/chat-samples?' + new URLSearchParams({ workspace_id: workspaceId });
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setPage(undefined);
    setSelected('');
    setIncludeContext(false);
    setError('');
    setLoading(true);
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(
          endpoint + '&' + new URLSearchParams({ q: query, offset: String(offset) }),
          { signal: controller.signal, cache: 'no-store' },
        );
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || '无法读取会话。');
        if (!controller.signal.aborted) setPage(data);
      } catch (e) {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : '无法读取会话。');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, 150);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [endpoint, open, query, offset, retry]);
  async function copy() {
    if (!selected || importing.current || disabled) return;
    importing.current = true;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(
        endpoint +
          '&' +
          new URLSearchParams({ turn_id: selected, include_context: includeContext ? '1' : '0' }),
        { cache: 'no-store' },
      );
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || '无法复制这条消息。');
      onImport(data);
      setSelected('');
      setIncludeContext(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : '无法复制这条消息。');
    } finally {
      importing.current = false;
      setBusy(false);
    }
  }
  return (
    <div id="chat-samples" className="space-y-2 rounded-lg border p-3 text-sm">
      <button
        type="button"
        className="font-semibold text-primary"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        从我的已完成对话取样
      </button>
      {open && (
        <fieldset disabled={busy} className="space-y-2">
          <p>
            默认只复制本轮问题和预期回答。个人附件和其他轮次不会自动写入团队样本。保存前可删改草稿，保存后评测集读者可查看。
          </p>
          <label className="block">
            检索会话标题或提问{' '}
            <input
              className={inputClass}
              maxLength={140}
              value={query}
              onChange={(e) => {
                setOffset(0);
                setQuery(e.target.value);
              }}
            />
          </label>
          {loading && <p role="status">正在读取本人已完成的轮次…</p>}
          {page?.items.length ? (
            <label className="block">
              选择轮次{' '}
              <select
                className={inputClass + ' w-full'}
                value={selected}
                onChange={(e) => {
                  setSelected(e.target.value);
                  setIncludeContext(false);
                }}
              >
                <option value="">请选择</option>
                {page.items.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.title} · 第 {t.seq} 轮 · {t.question}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            page && <p>没有匹配的已完成轮次。</p>
          )}
          <label className="block">
            <input
              type="checkbox"
              disabled={!selected}
              checked={includeContext}
              onChange={(e) => setIncludeContext(e.target.checked)}
            />{' '}
            我同意复制本轮已冻结的目标、验收条件或旧版纯文本材料到草稿，供保存到团队评测集。没有可复制的材料时留空。
          </label>
          <div className="flex items-center gap-3">
            {offset > 0 && (
              <button type="button" onClick={() => setOffset((n) => Math.max(0, n - pageSize))}>
                上一页
              </button>
            )}
            {page?.nextOffset != null && (
              <button type="button" onClick={() => setOffset(page.nextOffset!)}>
                下一页
              </button>
            )}
            <button
              type="button"
              className={inputClass}
              disabled={!selected || disabled}
              onClick={() => void copy()}
            >
              复制到样本草稿
            </button>
          </div>
          {error && (
            <p role="alert">
              {error}{' '}
              <button type="button" onClick={() => setRetry((n) => n + 1)}>
                重新读取
              </button>
            </p>
          )}
        </fieldset>
      )}
    </div>
  );
}
