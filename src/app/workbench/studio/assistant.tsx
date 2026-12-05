'use client';

import Link from 'next/link';
import { useRef, useState } from 'react';
import type { ModelPin } from '@/lib/workbench/model-connections/contracts';
import { type Bundle } from '@/lib/workbench/studio/contracts';
import { button, field, link, message, panel, primary, request } from './client';

type Agent = { agentId: string; version: number; label: string };
export function StudioAssistant({
  ws,
  appId,
  models,
  project,
  title,
  version,
  bundle,
  canBuild,
}: {
  ws: string;
  appId: string;
  models: ModelPin[];
  project: string | null;
  title: string;
  version: number;
  bundle: Bundle;
  canBuild: boolean;
}) {
  const [mode, setMode] = useState<'build' | 'consult'>(canBuild ? 'build' : 'consult');
  const [question, setQuestion] = useState(''),
    [paths, setPaths] = useState<string[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]),
    [agentKey, setAgentKey] = useState(''),
    [page, setPage] = useState(0),
    [hasMore, setHasMore] = useState(false);
  const [busy, setBusy] = useState(false),
    [notice, setNotice] = useState(''),
    [target, setTarget] = useState('');
  const retry = useRef({ signature: '', id: '' });
  const [modelId,setModelId] = useState('');
  const model = models.find(m => m.id === modelId) ?? null;
  const agent = agents.find((a) => a.agentId + '/' + a.version === agentKey);
  const selected = bundle.files.filter((f) => paths.includes(f.path));
  const prompt =
    question.trim() +
    '\n\n应用：' +
    title +
    ' · v' +
    version +
    (selected.length ? '\n所选源码文件（UTF-8，JSON）：\n' + JSON.stringify(selected) : '');
  const max = mode === 'consult' ? 4000 : 32000;
  async function listAgents(offset: number) {
    setNotice('');
    setBusy(true);
    try {
      const result = await request<{ rows: Agent[]; hasMore: boolean }>(
        '/api/workbench/chat?' +
          new URLSearchParams({ workspace_id: ws, view: 'agents', offset: String(offset) }),
      );
      setAgents(result.rows);
      setPage(offset);
      setHasMore(result.hasMore);
      setAgentKey(result.rows[0] ? result.rows[0].agentId + '/' + result.rows[0].version : '');
      if (!result.rows.length) setNotice('当前空间尚无已发布的咨询智能体。');
    } catch (e) {
      setNotice(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className={panel}>
      <summary className="cursor-pointer font-semibold">构建与咨询</summary>
      <form
        className="mt-4 grid max-w-3xl gap-3"
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy || !question.trim() || prompt.length > max) return;
          setBusy(true);
          setNotice('');
          setTarget('');
          try {
            const signature = JSON.stringify([mode, appId, project, version, model, agentKey, prompt]);
            if (retry.current.signature !== signature) retry.current = { signature, id: crypto.randomUUID() };
            if (mode === 'build' && project && canBuild) {
              await request('/api/workbench/studio/builds?' + new URLSearchParams({ workspace_id: ws }), {
                requestId: retry.current.id, appId, base: version, instruction: question.trim(), paths, model,
              });
              window.dispatchEvent(new Event('studio-build-submitted'));
              setTarget('#studio-build-history');
              setNotice('已提交到关联项目的生成队列。');
            } else if (mode === 'consult' && agent) {
              const result = await request<{ chatId: string }>(
                '/api/workbench/chat?' + new URLSearchParams({ workspace_id: ws }),
                {
                  action: 'start',
                  request_id: retry.current.id,
                  agent_id: agent.agentId,
                  version: agent.version,
                  question: prompt,
                },
              );
              setTarget(
                '/workbench/chat?' + new URLSearchParams({ workspace_id: ws, chat_id: result.chatId }),
              );
              setNotice('已提交到当前空间的智能体对话。');
            } else throw new Error('请选择可用的项目或咨询智能体。');
            setQuestion('');
            retry.current = { signature: '', id: '' };
          } catch (err) {
            setNotice(message(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        <fieldset disabled={busy} className="grid gap-3">
          <label className="grid gap-1 text-sm">
            处理方式
            <select
              className={field}
              value={mode}
              onChange={(e) => {
                const value = e.target.value as typeof mode;
                setMode(value);
                setNotice('');
                setTarget('');
                if (value === 'consult' && !agents.length) void listAgents(0);
              }}
            >
              {canBuild && <option value="build">在关联项目中构建</option>}
              <option value="consult">咨询工作空间智能体</option>
            </select>
          </label>
          {mode === 'build' && <label className="grid gap-1 text-sm">
            构建模型
            <select className={field} value={modelId} onChange={e => setModelId(e.target.value)}>
              <option value="">使用关联项目的部署模型</option>
              {models.map(m => <option key={m.id} value={m.id}>{m.model} · 空间连接修订 {m.revision}</option>)}
            </select>
          </label>}
          {mode === 'consult' && (
            <div className="flex flex-wrap items-end gap-2">
              <label className="grid flex-1 gap-1 text-sm">
                已发布的智能体
                <select className={field} value={agentKey} onChange={(e) => setAgentKey(e.target.value)}>
                  {!agents.length && <option value="">请选择智能体</option>}
                  {agents.map((a) => (
                    <option key={a.agentId + '/' + a.version} value={a.agentId + '/' + a.version}>
                      {a.label}
                    </option>
                  ))}
                </select>
              </label>
              <button type="button" className={button} onClick={() => void listAgents(0)}>
                读取智能体
              </button>
              {page > 0 && (
                <button
                  type="button"
                  className={button}
                  onClick={() => void listAgents(Math.max(0, page - 20))}
                >
                  上一页
                </button>
              )}
              {hasMore && (
                <button
                  type="button"
                  className={button}
                  onClick={() => void listAgents(page + agents.length)}
                >
                  下一页
                </button>
              )}
            </div>
          )}
          <fieldset className="grid gap-1 rounded-md border p-3 text-sm">
            <legend>随请求发送的文件 · 已保存的 v{version}</legend>
            {bundle.files.map((f) => (
              <label key={f.path} className="flex items-center gap-2 break-all">
                <input
                  type="checkbox"
                  checked={paths.includes(f.path)}
                  onChange={(e) =>
                    setPaths(e.target.checked ? [...paths, f.path] : paths.filter((p) => p !== f.path))
                  }
                />
                {f.path}
              </label>
            ))}
          </fieldset>
          <label className="grid gap-1 text-sm">
            {mode === 'build' ? '生成或修改要求' : '咨询问题'}
            <textarea
              className={field}
              rows={3}
              required
              maxLength={max}
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
            />
          </label>
          <p className="text-xs text-muted-foreground">
            含选中文件共 {prompt.length}/{max} 字符{prompt.length > max ? '，请缩短问题或减少文件。' : ''}
          </p>
          <button
            type="submit"
            className={primary + ' justify-self-start'}
            disabled={busy || !question.trim() || prompt.length > max || (mode === 'consult' && !agent)}
          >
            {mode === 'build' ? '提交项目生成' : '发送咨询'}
          </button>
        </fieldset>
        {notice && (
          <p role="status" className="text-sm">
            {notice}
          </p>
        )}
        {target && (
          <Link className={link} href={target}>
            查看执行记录
          </Link>
        )}
      </form>
    </details>
  );
}
