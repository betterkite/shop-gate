'use client';

import Link from 'next/link';
import { FlowMap } from './flow-map';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import type { ReleaseOption } from '@/lib/workbench/agents/contracts';
import type { FlowDetail, FlowDraft, FlowNode, NodeKind, ReleasedFlow } from '@/lib/workbench/flows/types';
import { btn, caption, card, field, flowApi, href, kinds, primary } from './view';

type Choices = { agents: ReleaseOption[]; connections: { id: string; name: string }[] };
type Props = { workspaceId: string; actorId: string; canEdit: boolean; canRun: boolean; flow: FlowDetail | null };
const initial: FlowDraft = {
  name: '', nodes: [
    { id: 'review', kind: 'review', name: '材料复核', instruction: '请核对任务输入并确认交付。', assignee: '', dependsOn: [] },
    { id: 'result', kind: 'artifact', name: '工作成果', dependsOn: ['review'] },
  ],
};

function newNode(kind: NodeKind): FlowNode {
  const base = { id: 'n_' + crypto.randomUUID().slice(0,8), name: kinds[kind], dependsOn: [] };
  switch (kind) {
    case 'agent': return { ...base, kind, agentId: '', version: 1, role: '', instruction: '' };
    case 'connector': return { ...base, kind, connectionId: '' };
    case 'review': return { ...base, kind, assignee: '', instruction: '' };
    case 'artifact': return { ...base, kind };
  }
}
const releaseKey = (agentId: string, version: number) => agentId + '/' + version;

export function FlowEditor({ workspaceId, actorId, canEdit, canRun, flow }: Props) {
  const router = useRouter();
  const [draft, setDraft] = useState<FlowDraft>(flow ? { name: flow.name, nodes: flow.nodes } : initial);
  const [kind, setKind] = useState<NodeKind>('agent');
  const [choices, setChoices] = useState<Choices>({ agents: [], connections: [] });
  const [hasMore, setHasMore] = useState(false);
  const [choiceError, setChoiceError] = useState('');
  const [choicesAttempt, retryChoices] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [version, setVersion] = useState(flow?.latestVersion ?? 0);
  const [preview, setPreview] = useState<ReleasedFlow | null>(null);
  const [members, setMembers] = useState<{ id: string; name: string }[]>([]);
  const hasReview = draft.nodes.some(n => n.kind === 'review');
  useEffect(() => {
    if (!canEdit || !hasReview || workspaceId.startsWith('account:')) return;
    const controller = new AbortController();
    const url = '/api/projects/' + encodeURIComponent(workspaceId) + '/members?' + new URLSearchParams({ workspace_id: workspaceId });
    void fetch(url, { cache: 'no-store', signal: controller.signal }).then(async res => {
      if (!res.ok) return;
      const data: { data: { ownerId?: string; memberships: { role: string; user: { id: string; name: string; banned: boolean } }[] } } = await res.json();
      const options = data.data.memberships.filter(m => m.role !== 'viewer' && !m.user.banned).map(m => m.user);
      const owner = data.data.ownerId;
      const names = options.map(({ id, name }) => ({ id, name }));
      if (owner && !names.some(m => m.id === owner)) names.push({ id: owner, name: '项目负责人' });
      if (!controller.signal.aborted) setMembers(names);
    }).catch(() => { /* IDs remain editable when the member directory is unavailable. */ });
    return () => controller.abort();
  }, [workspaceId, canEdit, hasReview]);
  const [input, setInput] = useState('');
  const launchKey = useRef({ signature: '', key: '' });
  const needsChoices = draft.nodes.some(n => n.kind === 'agent' || n.kind === 'connector');
  const path = flow ? '/' + encodeURIComponent(flow.id) : '';
  const dirty = !flow || draft.name !== flow.name || JSON.stringify(draft.nodes) !== JSON.stringify(flow.nodes);

  useEffect(() => {
    if (!needsChoices) return;
    let active = true;
    flowApi<Choices>(workspaceId, '/bindings').then(data => {
      if (active) { setChoices(data); setHasMore(data.agents.length === 30); setChoiceError(''); }
    }).catch(err => { if (active) setChoiceError(err.message); });
    return () => { active = false; };
  }, [workspaceId, needsChoices, choicesAttempt]);

  async function act(work: () => Promise<void>) {
    setBusy(true); setError('');
    try { await work(); } catch (e) { setError(e instanceof Error ? e.message : '操作未完成'); }
    finally { setBusy(false); }
  }
  function change(node: FlowNode) {
    setDraft(d => ({ ...d, nodes: d.nodes.map(n => n.id === node.id ? node : n) }));
  }
  async function save() {
    const saved = await flowApi<{ id: string; revision: number }>(workspaceId, path, flow ? 'PUT' : 'POST', { ...draft, revision: flow?.revision });
    router.replace(href(workspaceId, { flow_id: saved.id }));
    router.refresh();
  }
  async function launch() {
    const signature = JSON.stringify([flow!.id, version, input]);
    if (launchKey.current.signature !== signature) launchKey.current = { signature, key: crypto.randomUUID() };
    const run = await flowApi<{ id: string }>(workspaceId, path + '/runs', 'POST', { version, input, idempotencyKey: launchKey.current.key });
    router.push(href(workspaceId, { run_id: run.id }));
  }
  const scope = '?workspace_id=' + encodeURIComponent(workspaceId);
  return <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_18rem]">
    <section className={card}>
      <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="font-semibold">{flow ? '编辑流程' : '新建流程'}</h2>
        {flow && <span className={caption}>草稿修订 {flow.revision}</span>}</div>
      <FlowMap nodes={draft.nodes} />
      <datalist id="flow-reviewers"><option value={actorId}>我</option>{members.filter(m => m.id !== actorId).map(m =>
        <option key={m.id} value={m.id}>{m.name}</option>)}</datalist>
      <fieldset disabled={!canEdit || busy} className="space-y-4">
        <label className="block text-sm font-medium">流程名称<input className={field} value={draft.name} maxLength={100}
          placeholder="例如：周报审核与交付" onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
        {draft.nodes.map(node => <details open key={node.id} id={'flow-node-' + node.id} tabIndex={-1} className="rounded-xl border bg-background/70 p-3">
          <summary className="cursor-pointer font-medium">{node.name || '未命名节点'} <span className={caption}>· {kinds[node.kind]}</span></summary>
          <div className="mt-3 grid gap-3 text-sm">
            <label>节点名称<input className={field} value={node.name} maxLength={100} onChange={e => change({ ...node, name: e.target.value })} /></label>
            {node.kind === 'agent' && <>
              <label>智能体发布版本<select className={field} value={node.agentId ? releaseKey(node.agentId,node.version) : ''} onChange={e => {
                const release = choices.agents.find(a => releaseKey(a.agentId,a.version) === e.target.value);
                change({ ...node, agentId: release?.agentId ?? '', version: release?.version ?? 1 });
              }}><option value="">选择已发布版本</option>
                {node.agentId && !choices.agents.some(a => a.agentId === node.agentId && a.version === node.version) &&
                  <option value={releaseKey(node.agentId,node.version)}>{node.agentId} · v{node.version}</option>}
                {choices.agents.map(a => <option key={releaseKey(a.agentId,a.version)} value={releaseKey(a.agentId,a.version)}>{a.label}</option>)}
              </select></label>
              <div className="flex items-center gap-3"><Link className="text-primary underline" href={'/workbench/agents' + scope}>智能体工作室</Link>
                {hasMore && <button className={btn} onClick={() => act(async () => {
                  const more = await flowApi<Choices>(workspaceId, '/bindings', 'GET', undefined, { offset: String(choices.agents.length) });
                  setChoices({ ...more, agents: [...choices.agents, ...more.agents] }); setHasMore(more.agents.length === 30);
                })}>加载更多版本</button>}</div>
              <label>执行角色（选填）<input className={field} value={node.role} maxLength={200} onChange={e => change({ ...node, role: e.target.value })} /></label>
            </>}
            {node.kind === 'connector' && <>
              <label>只读连接<select className={field} value={node.connectionId} onChange={e => change({ ...node, connectionId: e.target.value })}>
                <option value="">选择已启用连接</option>
                {node.connectionId && !choices.connections.some(c => c.id === node.connectionId) && <option value={node.connectionId}>{node.connectionId}</option>}
                {choices.connections.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select></label><Link className="text-primary underline" href={'/workbench/connections' + scope}>管理连接</Link>
            </>}
            {(node.kind === 'review' || node.kind === 'agent') && <label>{node.kind === 'review' ? '审核要求' : '执行指令'}
              <textarea className={field} rows={2} maxLength={4000} value={node.instruction}
                onChange={e => change({ ...node, instruction: e.target.value })} /></label>}
            {node.kind === 'review' && <label>指定审批成员（选填）<input className={field} list="flow-reviewers" placeholder="选择或输入成员账号 ID，留空可由有权限的成员审批"
              value={node.assignee} maxLength={200} onChange={e => change({ ...node, assignee: e.target.value })} /></label>}
            <fieldset><legend className="mb-1 font-medium">依赖节点</legend><div className="flex flex-wrap gap-3">
              {draft.nodes.filter(n => n.id !== node.id && n.kind !== 'artifact').map(n => <label key={n.id} className="flex items-center gap-1">
                <input type="checkbox" checked={node.dependsOn.includes(n.id)} onChange={e => change({ ...node, dependsOn: e.target.checked
                  ? [...node.dependsOn, n.id] : node.dependsOn.filter(id => id !== n.id) })} />{n.name}</label>)}
            </div>{!node.dependsOn.length && <span className={caption}>直接使用任务输入</span>}</fieldset>
            <button className={btn + ' justify-self-start text-destructive'} onClick={() => setDraft(d => ({ ...d, nodes: d.nodes
              .filter(n => n.id !== node.id).map(n => ({ ...n, dependsOn: n.dependsOn.filter(id => id !== node.id) })) }))}>移除节点</button>
          </div></details>)}
        {canEdit && <div className="flex flex-wrap gap-2"><select aria-label="新增节点类型" className="rounded-lg border bg-background px-2" value={kind}
          onChange={e => setKind(e.target.value as NodeKind)}>{Object.entries(kinds).map(([value,label]) => <option key={value} value={value}>{label}</option>)}</select>
          <button className={btn} disabled={draft.nodes.length >= 32} onClick={() => setDraft(d => ({ ...d, nodes: [...d.nodes, newNode(kind)] }))}>添加节点</button></div>}
      </fieldset>
      {choiceError && <p role="alert" className="text-destructive">{choiceError} <button className={btn} onClick={() => retryChoices(i => i+1)}>重新载入绑定</button></p>}
      {canEdit && <div className="flex flex-wrap gap-2 border-t pt-4">
        <button className={primary} disabled={busy || !dirty} onClick={() => act(save)}>保存草稿</button>
        <button className={btn} disabled={busy || !flow || dirty} onClick={() => act(async () => {
          await flowApi(workspaceId, path + '/versions', 'POST', { revision: flow!.revision });
          router.refresh();
        })}>发布版本</button>
      </div>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </section>
    <aside className={card}><h2 className="font-semibold">发起任务</h2>
      {flow?.versions.length ? <><label className="block text-sm">流程版本<select className={field} value={version} onChange={e => { setVersion(Number(e.target.value)); setPreview(null); }}>
        {flow.versions.map(v => <option key={v.version} value={v.version}>v{v.version} · {v.name}</option>)}</select></label>
        <label className="block text-sm">任务输入<textarea className={field} rows={5} maxLength={32000} value={input}
          placeholder="填写本次运行的材料或问题" onChange={e => setInput(e.target.value)} /></label>
        <button className={primary} disabled={!canRun || busy} onClick={() => act(launch)}>启动任务</button>
        <button className={btn} disabled={busy} onClick={() => act(async () => {
          setPreview(await flowApi<ReleasedFlow>(workspaceId, path + '/versions', 'GET', undefined, { version: String(version) }));
        })}>查看版本定义</button>
        {preview && preview.version === version && <div className="space-y-2 border-t pt-3 text-sm"><h3 className="font-medium">{preview.name} · v{preview.version}</h3>
          <ol className="space-y-2">{preview.nodes.map(n => <li key={n.id}><strong>{n.name}</strong> · {kinds[n.kind]}
            <p className={caption}>{n.dependsOn.length ? '依赖 ' + n.dependsOn.map(id => preview.nodes.find(p => p.id === id)?.name).join('、') : '直接使用任务输入'}</p>
            {(n.kind === 'review' || n.kind === 'agent') && <p>{n.instruction}</p>}
            {n.kind === 'agent' && <p className={caption}>{n.role && n.role + ' · '}{n.agentId} · v{n.version}</p>}
            {n.kind === 'review' && n.assignee && <p className={caption}>指定成员 {n.assignee}</p>}
            {n.kind === 'connector' && <p className={caption}>连接 {n.connectionId}</p>}
          </li>)}</ol></div>}
      </> : <p className={caption}>保存草稿并发布第一个版本后，即可启动任务。</p>}
    </aside>
  </div>;
}
