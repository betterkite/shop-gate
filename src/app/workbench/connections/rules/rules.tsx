'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import type { businessDashboard } from '@/lib/workbench/connections/business-dashboard';

type Dashboard = Awaited<ReturnType<typeof businessDashboard>>;
type Data = Omit<Dashboard, 'reviews' | 'history'> & {
  reviews: (Omit<Dashboard['reviews'][number], 'expires'> & { expires: string })[];
  history: (Omit<Dashboard['history'][number], 'created'> & { created: string })[];
};
const statuses: Record<string, string> = {
  denied: '规则拒绝',
  review: '已提交复核',
  running: '读取中',
  succeeded: '已返回数据',
  receipt: '仅返回回执',
  failed: '读取未完成',
  external_failed: '外部服务失败',
  withheld: '授权变更，结果已扣留',
  pending: '待复核',
  approved: '已批准',
  consumed: '批准已使用',
  expired: '已过期',
  rejected: '已拒绝',
};
export function BusinessRules({ ws, data }: { ws: string; data: Data }) {
  const router = useRouter();
  const [connection, setConnection] = useState(data.bindings[0]?.id ?? data.rules[0]?.connectionId ?? '');
  const existing = data.rules.find((r) => r.connectionId === connection);
  const [edit, setEdit] = useState<{
    id: string;
    before: 'allow' | 'review' | 'deny';
    after: 'data' | 'receipt';
  }>();
  const before = edit?.id === connection ? edit.before : (existing?.before ?? 'deny');
  const after = edit?.id === connection ? edit.after : (existing?.after ?? 'data');
  const [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false);
  const [inputs, setInputs] = useState<Record<string, string>>({});
  async function post(command: object) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await fetch(
        '/api/workbench/connections/rules?' + new URLSearchParams({ workspace_id: ws }),
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(command) },
      );
      const result = await res.json();
      if (!res.ok) throw Error(result.message || '操作未完成。');
      setInputs({});
      setNotice('已保存');
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作未完成。');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-5">
      {data.selected && (
        <fieldset disabled={busy} className="grid gap-3 rounded-xl border p-4">
          <legend>
            助手调用规则 · {data.agents.find((a) => a.id === data.selected)?.name ?? data.selected}
          </legend>
          <label>
            操作与授权身份{' '}
            <select
              value={connection}
              onChange={(e) => {
                setConnection(e.target.value);
                setEdit(undefined);
              }}
            >
              {data.bindings.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name} · {b.method} · {b.identityLabel ?? b.catalogId}
                </option>
              ))}
              {data.rules
                .filter((r) => !data.bindings.some((b) => b.id === r.connectionId))
                .map((r) => (
                  <option key={r.connectionId} value={r.connectionId}>
                    {r.name}（不可用）
                  </option>
                ))}
            </select>
          </label>
          <label>
            调用前{' '}
            <select
              value={before}
              onChange={(e) => setEdit({ id: connection, before: e.target.value as typeof before, after })}
            >
              <option value="deny">拒绝调用</option>
              <option value="review">逐次复核参数</option>
              <option value="allow">允许只读调用</option>
            </select>
          </label>
          <label>
            调用后{' '}
            <select
              value={after}
              onChange={(e) => setEdit({ id: connection, before, after: e.target.value as typeof after })}
            >
              <option value="data">返回数据与回执</option>
              <option value="receipt">仅返回回执</option>
            </select>
          </label>
          <button
            className="w-fit rounded border px-3 py-1"
            disabled={!connection}
            onClick={() =>
              post({
                action: 'save',
                agentId: data.selected,
                connectionId: connection,
                before,
                after,
                revision: existing?.revision ?? 0,
              })
            }
          >
            保存调用规则
          </button>
        </fieldset>
      )}
      {!data.agents.length && <p>当前页没有助手。</p>}
      <div className="flex justify-between">
        <h2 className="font-semibold">待复核调用</h2>
        <button className="underline" onClick={() => router.refresh()}>
          刷新目录与回执
        </button>
      </div>
      {!data.reviews.length && <p>没有待复核的读取。</p>}
      {data.reviews.map((r) => (
        <fieldset disabled={busy} key={r.id} className="grid gap-2 rounded border p-3">
          <legend>
            {r.method} · {r.identity}
          </legend>
          <p>
            {r.actor} · 助手 {r.agent} v{r.version} · 截止 {new Date(r.expires).toLocaleString()}
          </p>
          <label>
            核对申请人提供的原查询参数{' '}
            <input
              className="border"
              autoComplete="off"
              maxLength={4096}
              value={inputs[r.id] ?? ''}
              onChange={(e) => setInputs({ ...inputs, [r.id]: e.target.value })}
            />
          </label>
          <details>
            <summary>参数摘要与复核编号</summary>
            <p className="break-all">
              {r.hash} · {r.id}
            </p>
          </details>
          <div className="flex gap-3">
            <button
              disabled={!inputs[r.id]?.trim()}
              onClick={() => post({ action: 'approve', id: r.id, input: inputs[r.id] })}
            >
              批准一次
            </button>
            <button onClick={() => post({ action: 'reject', id: r.id })}>拒绝此次请求</button>
          </div>
        </fieldset>
      ))}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <h2 className="font-semibold">最近调用回执</h2>
      {!data.history.length && <p>没有调用记录。</p>}
      {data.history.map((c) => (
        <div key={c.id} className="border-t py-2 text-sm">
          <p>
            {c.method} · {c.identity} · {statuses[c.status]} · {new Date(c.created).toLocaleString()}
          </p>
          <p>
            {c.actor} · 助手 {c.agent} v{c.version} · {c.adapter} · 规则版本 {c.revision}
          </p>
          {c.reviewState && (
            <p>
              {statuses[c.reviewState]} {c.reviewer}
            </p>
          )}
          <p className="break-all">回执 {c.id}</p>
        </div>
      ))}
    </div>
  );
}
