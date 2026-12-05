'use client';

import { useState } from 'react';
import { capabilityLabels, limits, stageLabels, type AgentDefinition } from '@/lib/workbench/agents/contracts';
import { modelName } from '@/lib/workbench/agents/catalog';
import { AgentRequestError, agentRequest, field, primary, secondary } from './client';

import { ImagePlanLinks } from './image-plan-links';
import type { StageRoute } from '@/lib/workbench/agents/stages';

type Preview = Pick<AgentDefinition, 'model' | 'maxTurns' | 'capabilities' | 'skills' | 'modelConnections'> & { stages: StageRoute[]; budget: { inputTokens: number; outputTokens: number }; messages: { role: string; content: string }[] };

export function TestPanel({ workspaceId, actorId, agentId, version }: { workspaceId: string; actorId: string; agentId: string; version: number }) {
  const [instruction, setInstruction] = useState('');
  const [context, setContext] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [preview, setPreview] = useState<Preview>();
  const [output, setOutput] = useState('');
  const clear = () => { setPreview(undefined); setOutput(''); setNotice(''); };
  async function submit(run: boolean) {
    clear(); setBusy(true);
    let key: string | undefined;
    try {
      const path = '/' + agentId + '/releases/' + version + '/test';
      if (!run) {
        const data = await agentRequest<{ preview: Preview }>(workspaceId, path, 'POST', { mode: 'preview', instruction, context });
        setPreview(data.preview);
        return;
      }
      // Persist the operation identity across a reload following an ambiguous HTTP response.
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([actorId, workspaceId, agentId, version, instruction, context])));
      key = 'workbench-agent-test:' + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
      const operationId = sessionStorage.getItem(key) || crypto.randomUUID();
      sessionStorage.setItem(key, operationId);
      const result = await agentRequest<{ text: string }>(workspaceId, path, 'POST', { mode: 'run', operationId, instruction, context });
      setOutput(result.text);
      sessionStorage.removeItem(key);
    } catch (error) {
      if (key && error instanceof AgentRequestError && error.operationFinal) sessionStorage.removeItem(key);
      setNotice(error instanceof Error ? error.message : '测试失败。');
    }
    finally { setBusy(false); }
  }
  return <form className="space-y-4 rounded-xl border bg-card p-5" onSubmit={event => {
    event.preventDefault();
    void submit((event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'run');
  }}>
    <h3 className="font-semibold">测试 v{version}</h3>
    <fieldset disabled={busy} className="space-y-3 text-sm font-medium">
      <label className="block">测试指令<textarea className={field} required maxLength={limits.instruction} rows={2} value={instruction}
        onChange={event => { clear(); setInstruction(event.target.value); }} /></label>
      <label className="block">本次材料（可选）<textarea className={field} maxLength={limits.context} rows={3} value={context}
        onChange={event => { clear(); setContext(event.target.value); }} /></label>
      <div className="flex flex-wrap gap-2"><button className={secondary}>预览模型输入</button>
        <button value="run" className={primary}>调用模型测试</button></div>
      <p className="text-xs font-normal text-muted-foreground">预览仅组装输入。调用模型会使用当前账号配额。</p>
    </fieldset>
    {busy && <p role="status" className="text-sm">正在处理…</p>}
    {preview && <div className="space-y-2 rounded-lg bg-muted p-3 text-sm">
      <p>{modelName(preview.model)} · 最多 {preview.maxTurns} 轮</p>
      <ol className="list-decimal pl-5">{preview.stages.map(route => <li key={route.stage}>{stageLabels[route.stage]} · {modelName(route.model)}
        {route.fallback && ' · 备用 ' + modelName(route.fallback)} · 主模型重试 {route.retries} 次</li>)}</ol>
      <p>共用预算 · 输入 {preview.budget.inputTokens} / 输出 {preview.budget.outputTokens} Token</p>
      {preview.stages.length > 1 && <p>下方为首阶段输入。后续阶段在运行时接收前序结果。</p>}
      <p>执行阶段工具权限 · {preview.capabilities.map(cap => capabilityLabels[cap]).join('、') || '无'}</p>
      {preview.skills?.map(pin => <p key={pin.id} className="break-all">技能 · {pin.id} · v{pin.version} · SHA-256 {pin.digest}</p>)}
      {preview.modelConnections?.map(pin => <p key={pin.model}>模型连接 · {modelName(pin.model)} · {pin.id} · r{pin.revision}</p>)}
      {preview.messages.map((message,i) => <div key={i}><strong>{message.role === 'system' ? '系统提示' : '用户输入'}</strong>
        <pre className="mt-1 whitespace-pre-wrap break-words font-sans">{message.content}</pre></div>)}
    </div>}
    {output && <div role="status" className="rounded-lg bg-accent p-4 text-sm"><strong>模型答复</strong>
      <p className="mt-2 whitespace-pre-wrap break-words">{output}</p><ImagePlanLinks text={output} workspaceId={workspaceId} /></div>}
    {notice && <p role="alert" className="text-sm text-destructive">{notice}</p>}
  </form>;
}
