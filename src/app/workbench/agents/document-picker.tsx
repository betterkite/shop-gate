'use client';

import { useEffect, useState } from 'react';
import {
  documentLimit,
  type DocumentBinding,
  type DocumentChoice,
} from '@/lib/workbench/library/document-bindings/contracts';

export function DocumentPicker({
  workspaceId,
  selected,
  editable,
  change,
}: {
  workspaceId: string;
  selected: DocumentBinding[];
  editable: boolean;
  change: (pins: DocumentBinding[]) => void;
}) {
  const [items, setItems] = useState<DocumentChoice[]>([]);
  const [offset, setOffset] = useState(0);
  const [next, setNext] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(editable);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!editable) return;
    const controller = new AbortController();
    const params = new URLSearchParams({
      workspace_id: workspaceId,
      offset: String(offset),
    });
    setLoading(true);
    setError('');
    async function load() {
      try {
        const response = await fetch('/api/workbench/agents/documents?' + params, {
          cache: 'no-store',
          signal: controller.signal,
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || '读取资料列表失败。');
        if (controller.signal.aborted) return;
        setItems((previous) => (offset ? [...previous, ...data.items] : data.items));
        setNext(data.nextOffset);
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : '读取资料列表失败。');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [workspaceId, editable, offset, attempt]);

  function choose(item: DocumentChoice, checked: boolean) {
    const others = selected.filter((pin) => pin.id !== item.id);
    change(checked ? [...others, { workspaceId, id: item.id, version: item.version }] : others);
  }
  const unavailable = selected.filter(
    (pin) => !items.some((row) => row.id === pin.id && row.version === pin.version),
  );
  return (
    <fieldset className="space-y-2">
      <legend>
        允许助手检索的本地资料（{selected.length}/{documentLimit}）
      </legend>
      <p className="text-sm font-normal text-muted-foreground">
        可绑定本空间已发布的文档和笔记。发布助手后生效。未绑定时，本地检索返回空结果。
      </p>
      {items.map((row) => {
        const pin = selected.find((item) => item.id === row.id);
        return (
          <label key={row.id + ':' + row.version} className="flex items-center gap-2 font-normal">
            <input
              type="checkbox"
              checked={pin?.version === row.version}
              disabled={!editable || (!pin && selected.length >= documentLimit)}
              onChange={(e) => choose(row, e.target.checked)}
            />
            {row.title} · v{row.version} · {row.kind === 'document' ? '文档' : '笔记'}
          </label>
        );
      })}
      {unavailable.map((pin) => (
        <div key={pin.id} className="text-sm font-normal">
          {pin.id} · v{pin.version}
          {editable && (
            <button
              className="ml-2 underline"
              type="button"
              onClick={() => change(selected.filter((p) => p.id !== pin.id))}
            >
              移除绑定
            </button>
          )}
        </div>
      ))}
      {error && (
        <p role="alert">
          {error}{' '}
          <button className="underline" type="button" onClick={() => setAttempt((n) => n + 1)}>
            重试
          </button>
        </p>
      )}
      {loading && <p role="status">正在读取已发布资料…</p>}
      {editable && !loading && !error && !items.length && <p>当前工作空间还没有已发布的本地资料。</p>}
      {next !== null && !error && (
        <button
          className="text-sm underline"
          type="button"
          disabled={loading}
          onClick={() => setOffset(next)}
        >
          更多资料版本
        </button>
      )}
    </fieldset>
  );
}
