'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import type { ModelConnectionView, ModelServiceOption } from '@/lib/workbench/model-connections/contracts';
const field = 'w-full rounded-md border bg-background p-2 text-sm';
export function ModelConnectionPanel({
  workspaceId,
  actorId,
  models,
  connections,
}: {
  workspaceId: string;
  actorId: string;
  models: ModelServiceOption[];
  connections: ModelConnectionView[];
}) {
  const router = useRouter(),
    [model, setModel] = useState<string>(models[0]?.id ?? ''),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState('');
  const route = models.find((m) => m.id === model);
  const selected = connections.find((c) => c.model === model);
  async function send(body: object, replayKey?: string) {
    setBusy(true);
    setNotice('');
    try {
      const response = await fetch(
        '/api/workbench/model-connections?' + new URLSearchParams({ workspace_id: workspaceId }),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          cache: 'no-store',
        },
      );
      const data = await response.json();
      if (replayKey && (response.ok || data.final)) sessionStorage.removeItem(replayKey);
      if (!response.ok) throw new Error(data.error ?? data.message ?? '请求失败。');
      setNotice(
        data.state === 'tested'
          ? '测试通过 · ' +
              data.protocol +
              ' · 请求 ' +
              data.wireModel +
              ' · 返回 ' +
              data.reportedModel +
              ' · ' +
              data.tokens +
              ' Token'
          : data.state === 'verified'
            ? '服务商模型目录已确认访问权限。'
            : data.state === 'disabled'
              ? '已停用连接。'
              : '已加密保存，请验证模型权限。',
      );
    } catch (e) {
      setNotice(e instanceof Error ? e.message : '请求失败。');
    } finally {
      setBusy(false);
      router.refresh();
    }
  }
  function testConnection(c: ModelConnectionView) {
    const release = c.testRelease;
    if (!release) return;
    const replayKey = JSON.stringify([
      'model-connection-test',
      workspaceId,
      actorId,
      c.id,
      c.revision,
      release.agentId,
      release.version,
    ]);
    const requestId = sessionStorage.getItem(replayKey) ?? crypto.randomUUID();
    sessionStorage.setItem(replayKey, requestId);
    void send(
      {
        action: 'test',
        id: c.id,
        revision: c.revision,
        agentId: release.agentId,
        version: release.version,
        requestId,
      },
      replayKey,
    );
  }
  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget,
      data = new FormData(form);
    const key = data.get('key');
    if (typeof key !== 'string' || !key) return;
    const keyField = form.elements.namedItem('key') as HTMLInputElement;
    keyField.value = '';
    void send({
      action: 'save',
      model,
      key,
      revision: selected?.revision ?? 0,
      confirmed: data.get('confirmed') === 'on',
    });
  }
  return (
    <>
      <form onSubmit={save} className="rounded-xl border bg-card p-4">
        <fieldset disabled={busy || !models.length} className="space-y-3">
          <label className="block">
            部署已启用的服务商与模型
            <select className={field} value={model} onChange={(e) => setModel(e.target.value)}>
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name} · {m.service} · {m.wireModel}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            模型服务密钥
            <input
              className={field}
              required
              maxLength={4096}
              name="key"
              type="password"
              autoComplete="new-password"
            />
          </label>
          <label className="block text-sm">
            <input type="checkbox" name="confirmed" required key={model} /> 我有权将 {route?.service}{' '}
            凭据绑定到空间 {workspaceId}，通过 {route?.protocol} 使用模型 {route?.wireModel}。
          </label>
          {selected && <p className="text-sm">轮换密钥会生成新修订，助手需重新选择并发布。</p>}
          <button className="rounded bg-primary px-3 py-2 text-primary-foreground">
            {selected ? '保存新修订' : '保存连接'}
          </button>
        </fieldset>
      </form>
      <ul className="divide-y rounded-xl border bg-card">
        {connections.map((c) => (
          <li key={c.id} className="space-y-2 p-4">
            <strong>
              {c.service && c.service + ' · '}
              {c.wireModel} · {c.protocol} · r{c.revision}
            </strong>
            <p className="text-sm">
              {c.state === 'verified' ? '模型目录权限已确认' : c.state === 'disabled' ? '已停用' : '待验证'}
              {c.checkedAt && ' · ' + c.checkedAt}
            </p>
            {c.state !== 'disabled' && (
              <div className="flex gap-4 text-sm text-primary">
                <button
                  disabled={busy}
                  onClick={() => void send({ action: 'verify', id: c.id, revision: c.revision })}
                >
                  验证模型目录权限
                </button>
                <button
                  disabled={busy}
                  onClick={() => void send({ action: 'disable', id: c.id, revision: c.revision })}
                >
                  停用并清除密钥
                </button>
              </div>
            )}
            {c.lastTest && (
              <p className="text-sm">
                最近通过 · {c.lastTest.checkedAt} · {c.lastTest.protocol} · 请求 {c.lastTest.wireModel} · 返回{' '}
                {c.lastTest.reportedModel} · {c.lastTest.tokens} Token
              </p>
            )}
            {c.testRelease && (
              <button
                className="text-sm text-primary underline"
                disabled={busy}
                onClick={() => testConnection(c)}
              >
                发送模型测试 · {c.testRelease.name} v{c.testRelease.version}（最多 32 输出 Token）
              </button>
            )}
            {c.state === 'verified' && !c.testRelease && (
              <p className="text-sm">
                在助手工作室发布绑定此修订的版本后，可用固定提示词测试推理并记录用量。
              </p>
            )}
          </li>
        ))}
      </ul>
      {notice && <p role="status">{notice}</p>}
      <Link
        className="text-sm text-primary underline"
        href={'/workbench/agents?' + new URLSearchParams({ workspace_id: workspaceId })}
      >
        返回助手工作室
      </Link>
    </>
  );
}
