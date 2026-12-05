'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { PI_AGENT_DEFAULT_MODEL, PI_AGENT_MODEL_DEFINITIONS } from '@/lib/constants/models';
import { capabilityLabels, limits, type AgentDefinition, type AgentDraft, type Capability } from '@/lib/workbench/agents/contracts';

const blank: AgentDefinition = { name: '', purpose: '', prompt: '', model: PI_AGENT_DEFAULT_MODEL, maxTurns: 2, capabilities: [] };
export const field = 'mt-1 w-full rounded-lg border bg-background px-3 py-2 text-sm font-normal text-foreground';
export const secondary = 'rounded-lg border bg-card px-3 py-2 text-sm font-medium hover:bg-accent disabled:opacity-50';
export const primary = 'rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50';

export class AgentRequestError extends Error {
  constructor(message: string, readonly operationFinal: boolean) { super(message); }
}

export async function agentRequest<T>(workspaceId: string, path: string, method: string, body: unknown): Promise<T> {
  const response = await fetch('/api/workbench/agents' + path + '?' + new URLSearchParams({ workspace_id: workspaceId }), {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store',
  });
  const data = await response.json();
  if (!response.ok) throw new AgentRequestError(data.message || '提交失败，请重新载入后查看。', response.headers.get('X-Agent-Operation') === 'final');
  return data as T;
}
export function Editor({ workspaceId, draft, editable }: { workspaceId: string; draft?: AgentDraft; editable: boolean }) {
  const router = useRouter();
  const [definition, setDefinition] = useState(draft?.definition ?? blank);
  const [saved, setSaved] = useState(draft);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const dirty = JSON.stringify(definition) !== JSON.stringify(saved?.definition);
  const set = <K extends keyof AgentDefinition>(key: K, value: AgentDefinition[K]) => setDefinition({ ...definition, [key]: value });
  async function submit(publish: boolean) {
    setBusy(true); setNotice('');
    try {
      let current = saved;
      if (!current || dirty) {
        const data = await agentRequest<{ agent: AgentDraft }>(workspaceId, current ? '/' + current.id : '', current ? 'PATCH' : 'POST',
          current ? { revision: current.revision, definition } : definition);
        current = data.agent;
        setSaved(current);
        setDefinition(current.definition);
      }
      const params = new URLSearchParams({ workspace_id: workspaceId, agent_id: current.id });
      if (publish) {
        const { release } = await agentRequest<{ release: { version: number } }>(workspaceId, '/' + current.id + '/releases', 'POST', { revision: current.revision });
        params.set('version', String(release.version));
      }
      setNotice(publish ? '版本已发布。' : '草稿已保存。');
      router.replace('/workbench/agents?' + params, { scroll: false });
      router.refresh();
    } catch (error) { setNotice(error instanceof Error ? error.message : '保存失败。'); }
    finally { setBusy(false); }
  }
  return <form className="space-y-5" onSubmit={event => {
    event.preventDefault();
    void submit((event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'publish');
  }}>
    <fieldset disabled={!editable || busy} className="space-y-4 text-sm font-medium">
      <label className="block">智能体名称<input className={field} value={definition.name} required maxLength={limits.name}
        onChange={event => set('name', event.target.value)} /></label>
      <label className="block">用途<textarea className={field} rows={2} value={definition.purpose} required maxLength={limits.purpose}
        onChange={event => set('purpose', event.target.value)} /></label>
      <label className="block">系统提示词<textarea className={field} rows={5} value={definition.prompt} required maxLength={limits.prompt}
        onChange={event => set('prompt', event.target.value)} /></label>
      <div className="grid gap-4 sm:grid-cols-[2fr_1fr]">
        <label>模型<select className={field} value={definition.model} onChange={event => set('model', event.target.value as AgentDefinition['model'])}>
          {PI_AGENT_MODEL_DEFINITIONS.map(model => <option key={model.id} value={model.id}>{model.name}</option>)}
        </select></label>
        <label>最多运行轮数<select className={field} value={definition.maxTurns} onChange={event => set('maxTurns', Number(event.target.value))}>
          {[1, 2, 3, 4].map(turns => <option key={turns} value={turns}>{turns} 轮</option>)}
        </select></label>
      </div>
      <fieldset><legend className="mb-2">允许使用的工具</legend><div className="flex flex-wrap gap-2">
        {(Object.keys(capabilityLabels) as Capability[]).map(key => <label key={key} className="flex items-center gap-2 rounded-lg border px-3 py-2 font-normal">
          <input type="checkbox" checked={definition.capabilities.includes(key)} onChange={event => set('capabilities', event.target.checked
            ? [...definition.capabilities, key] : definition.capabilities.filter(item => item !== key))} />{capabilityLabels[key]}
        </label>)}
      </div></fieldset>
    </fieldset>
    {editable && <div className="flex flex-wrap gap-2">
      <button className={secondary} disabled={busy || !dirty}>保存草稿</button>
      <button className={primary} value="publish" disabled={busy}>{dirty ? '保存并发布版本' : '发布此草稿'}</button>
    </div>}
    {notice && <p role="status" className="text-sm">{notice}</p>}
  </form>;
}
