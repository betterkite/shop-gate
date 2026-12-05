'use client';

import { useState, type FormEvent, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { eventLabels } from '@/lib/workbench/hooks/contracts';

const button = 'rounded-md border bg-card px-3 py-2 text-sm hover:bg-accent disabled:opacity-50';
const field = 'block w-full rounded-md border bg-background px-3 py-2';
type Option = { id: string; name: string };

function Submit({
  workspaceId,
  path = '',
  method = 'POST',
  payload,
  label,
  children,
}: {
  workspaceId: string;
  path?: string;
  method?: string;
  payload: (form: FormData) => object;
  label: string;
  children?: ReactNode;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const body = payload(new FormData(event.currentTarget));
    setBusy(true);
    setMessage('');
    try {
      const result = await fetch(
        '/api/workbench/hooks' + path + '?' + new URLSearchParams({ workspace_id: workspaceId }),
        {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
      );
      if (!result.ok) {
        const response = await result.json();
        throw new Error(response.message || '操作失败。');
      }
      setMessage('已保存');
      router.refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '操作失败，请重试。');
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={submit} className="space-y-3">
      {children}
      <button type="submit" className={button} disabled={busy}>
        {label}
      </button>
      {message && (
        <span className="ml-2 text-sm" role="status">
          {message}
        </span>
      )}
    </form>
  );
}

export function Register({
  workspaceId,
  releases,
  members,
  connections,
}: {
  workspaceId: string;
  releases: { flow_id: string; name: string; version: number }[];
  members: Option[];
  connections: Option[];
}) {
  const [action, setAction] = useState('todo');
  if (!releases.length) return <p>请先发布一个工作流版本。</p>;
  return (
    <Submit
      workspaceId={workspaceId}
      label="注册规则"
      payload={(form) => {
        const release = releases[Number(form.get('release'))];
        return {
          flowId: release.flow_id,
          version: release.version,
          event: form.get('event'),
          action,
          ...(action === 'todo'
            ? { assigneeId: form.get('target') }
            : { connectionId: form.get('target'), confirmDelivery: form.get('consent') === 'on' }),
        };
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <label>
          发布版本
          <select className={field} name="release">
            {releases.map((r, i) => (
              <option key={r.flow_id + ':' + r.version} value={i}>
                {r.name} · v{r.version}
              </option>
            ))}
          </select>
        </label>
        <label>
          触发条件
          <select className={field} name="event">
            {Object.entries(eventLabels).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label>
          操作
          <select className={field} value={action} onChange={(e) => setAction(e.target.value)}>
            <option value="todo">分派内部待办</option>
            {connections.length > 0 && <option value="notify">发送连接器通知</option>}
          </select>
        </label>
        <label>
          {action === 'todo' ? '接收成员' : '投递连接'}
          <select key={action} className={field} name="target">
            {(action === 'todo' ? members : connections).map((m) => (
              <option value={m.id} key={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      {action === 'notify' && (
        <label className="block">
          <input name="consent" type="checkbox" required /> 允许向选定连接发送此版本的运行编号和触发原因
        </label>
      )}
    </Submit>
  );
}

export function Toggle({
  workspaceId,
  id,
  enabled,
  notify,
}: {
  workspaceId: string;
  id: string;
  enabled: boolean;
  notify: boolean;
}) {
  return (
    <Submit
      workspaceId={workspaceId}
      path={'/' + encodeURIComponent(id)}
      method="PATCH"
      label={enabled ? '暂停' : '启用'}
      payload={(form) => ({
        enabled: !enabled,
        ...(!enabled && notify && { confirmDelivery: form.get('consent') === 'on' }),
      })}
    >
      {!enabled && notify && (
        <label className="block text-sm">
          <input name="consent" type="checkbox" required /> 允许恢复向此连接发送通知
        </label>
      )}
    </Submit>
  );
}

export function Handle({ workspaceId, id }: { workspaceId: string; id: string }) {
  return <Submit workspaceId={workspaceId} path={'/todos/' + id} label="标记已处理" payload={() => ({})} />;
}
