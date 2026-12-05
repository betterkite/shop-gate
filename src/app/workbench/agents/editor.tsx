'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import type { ModelOption } from '@/lib/workbench/agents/catalog';
import { PI_AGENT_DEFAULT_MODEL } from '@/lib/constants/models';
import { capabilityLabels, limits, type AgentDefinition, type AgentDraft, type Capability } from '@/lib/workbench/agents/contracts';

import { agentRequest, field, primary, secondary } from './client';
import { DocumentPicker } from './document-picker';
import { AgentAttachments } from './attachments';
import { ConnectionGrants } from './connection-grants';
import { ModelSettings } from './model-settings';

const blank: AgentDefinition = { name: '', purpose: '', prompt: '', model: PI_AGENT_DEFAULT_MODEL, maxTurns: 2, capabilities: [] };
export function Editor({ workspaceId, draft, editable, models, template, defaults }: { workspaceId: string; draft?: AgentDraft; editable: boolean; models: ModelOption[]; template?: AgentDefinition; defaults?: Partial<Pick<AgentDefinition, 'model' | 'modelConnections' | 'compression'>> }) {
  const router = useRouter();
  const [definition, setDefinition] = useState(draft?.definition ?? { ...(template ?? blank), ...defaults });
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
      <ModelSettings definition={definition} onChange={setDefinition} models={models} />
      {editable && <ConnectionGrants workspace={workspaceId} selected={definition.readConnections??[]} change={readConnections=>setDefinition({...definition,readConnections})} />}
      <AgentAttachments workspaceId={workspaceId} definition={definition} onChange={setDefinition} />
      <fieldset><legend className="mb-2">允许使用的工具</legend><div className="flex flex-wrap gap-2">
        {(Object.keys(capabilityLabels) as Capability[]).map(key => <label key={key} className="flex items-center gap-2 rounded-lg border px-3 py-2 font-normal">
          <input type="checkbox" checked={definition.capabilities.includes(key)} onChange={event => set('capabilities', event.target.checked
            ? [...definition.capabilities, key] : definition.capabilities.filter(item => item !== key))} />{capabilityLabels[key]}
        </label>)}
      </div></fieldset>
      {definition.capabilities.includes('search_library') && <DocumentPicker key={workspaceId} workspaceId={workspaceId}
        selected={definition.documentBindings ?? []} editable={editable} change={pins => set('documentBindings', pins)} />}
    </fieldset>
    {editable && <div className="flex flex-wrap gap-2">
      <button className={secondary} disabled={busy || !dirty}>保存草稿</button>
      <button className={primary} value="publish" disabled={busy}>{dirty ? '保存并发布版本' : '发布此草稿'}</button>
    </div>}
    {notice && <p role="status" className="text-sm">{notice}</p>}
  </form>;
}
