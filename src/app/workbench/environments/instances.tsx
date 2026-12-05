'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { EnvironmentInstance } from '@/lib/workbench/environments/instances';

type Row = Omit<EnvironmentInstance, 'started' | 'expires' | 'ended'> & {
  started: string;
  expires: string;
  ended: string | null;
};
const statuses: Record<string, string> = {
  running: '执行中',
  stopping: '等待执行器停止',
  stopped: '执行器已停止',
  expired: '已到期',
  unconfirmed: '已回收，执行器未回执',
  succeeded: '已完成',
  failed: '执行失败',
};
const kinds = { local: '本机', ssh: 'SSH', k3s: 'K3s' };
export function Instances({
  ws,
  runners,
  selection,
  canManage,
  canRun,
  rows,
  chatId,
}: {
  ws: string;
  runners: { id: string; name: string }[];
  selection: { id: string | null; revision: number };
  canManage: boolean;
  canRun: boolean;
  rows: Row[];
  chatId?: string;
}) {
  const router = useRouter();
  const [recent, setRecent] = useState(rows);
  useEffect(() => {
    setRecent(rows);
  }, [rows]);
  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    async function refresh() {
      if (pending || document.visibilityState === 'hidden') return;
      pending = true;
      try {
        const response = await fetch(
          '/api/workbench/environments/settings?' +
            new URLSearchParams({ workspace_id: ws, ...(chatId && { chat_id: chatId }) }),
          { cache: 'no-store', signal: controller.signal },
        );
        const data = await response.json();
        if (!response.ok) throw Error(data.message || '无法加载实例。');
        if (!controller.signal.aborted) setRecent(data.instances);
      } catch (e) {
        if (!controller.signal.aborted) {
          setRecent([]);
          setError(e instanceof Error ? e.message : '无法加载实例。');
        }
      } finally {
        pending = false;
      }
    }
    const timer = setInterval(() => void refresh(), 3000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [ws, chatId]);
  const [selected, setSelected] = useState(selection.id ?? ''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const stale = selection.id && !runners.some((r) => r.id === selection.id);
  async function mutate(settings: boolean, body: object) {
    setBusy(true);
    setError('');
    try {
      const res = await fetch(
        '/api/workbench/environments' +
          (settings ? '/settings' : '') +
          '?' +
          new URLSearchParams({ workspace_id: ws }),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
      );
      const data = await res.json();
      if (!res.ok) throw Error(data.message ?? '操作未完成。');
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作未完成。');
    } finally {
      setBusy(false);
    }
  }
  const current = runners.find((r) => r.id === selection.id);
  return (
    <section className="space-y-3 rounded-xl border bg-card p-4">
      <h2 className="font-semibold">空间默认环境</h2>
      <p>{stale ? '原默认环境已失效，请重新选择。' : (current?.name ?? '尚未设置')}</p>
      {canManage && (
        <fieldset disabled={busy} className="flex flex-wrap gap-2">
          <label>
            默认运行环境{' '}
            <select value={selected} onChange={(e) => setSelected(e.target.value)}>
              <option value="">不设置</option>
              {stale && (
                <option value={selection.id!} disabled>
                  已失效
                </option>
              )}
              {runners.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          </label>
          <button
            className="rounded border px-2"
            disabled={selected === (selection.id ?? '')}
            onClick={() => mutate(true, { id: selected || null, revision: selection.revision })}
          >
            保存默认环境
          </button>
        </fieldset>
      )}
      <div className="flex justify-between">
        <h2 className="font-semibold">{chatId ? '本对话的运行实例' : '最近运行实例'}</h2>
        <button className="text-sm underline" onClick={() => router.refresh()}>
          刷新实例
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {!recent.length && <p>暂无运行记录。</p>}
      {recent.map((r) => (
        <div key={r.id} className="space-y-1 border-t py-2 text-sm">
          <p>
            {r.label} · {kinds[r.kind]} · {statuses[r.status]}
          </p>
          <p>
            开始 {new Date(r.started).toLocaleString()} · 到期 {new Date(r.expires).toLocaleString()}
            {r.ended && ' · 结束 ' + new Date(r.ended).toLocaleString()}
          </p>
          {r.kind !== 'local' && ['stopped', 'expired', 'unconfirmed'].includes(r.status) && (
            <p>远端进程状态请由部署方核对。</p>
          )}
          <p className="break-all">实例 {r.id}</p>
          {r.chatId && (
            <a
              className="underline"
              href={'/workbench/chat?' + new URLSearchParams({ workspace_id: ws, chat_id: r.chatId })}
            >
              打开所属对话
            </a>
          )}
          {canRun && r.status === 'running' && (
            <button
              className="ml-2 rounded border px-2"
              disabled={busy}
              onClick={() => mutate(false, { action: 'stop', instanceId: r.id })}
            >
              终止此实例
            </button>
          )}
        </div>
      ))}
    </section>
  );
}
