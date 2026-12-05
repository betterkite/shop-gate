'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { ReleaseOption } from '@/lib/workbench/agents/contracts';
import { ChatSamplePicker } from './chat-sample-picker';
import { budget, checkLabels, type Sample, type Suite, type SuiteDefinition } from '@/lib/workbench/evaluations/contracts';

const field = 'mt-1 w-full rounded-lg border bg-background px-3 py-2 text-sm text-foreground';
const secondary = 'rounded-lg border px-3 py-2 text-sm hover:bg-accent disabled:opacity-50';
const primary = 'rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50';
const newCase = (): Sample => ({ title: '', instruction: '', context: '', checks: [{ kind: 'contains', value: '' }] });
function message(error: unknown) { return error instanceof Error ? error.message : '操作失败，请重试。'; }
async function submit<T>(workspaceId: string, path: string, method: string, body: unknown): Promise<T> {
  const url = '/api/workbench/evaluations' + path + '?' + new URLSearchParams({ workspace_id: workspaceId });
  const response = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.message || '提交失败。');
  return data as T;
}

function ReleaseSelect({ workspaceId, agentId, current, exclude, optional, onChange }: {
  workspaceId: string; agentId?: string; current?: ReleaseOption; exclude?: number; optional?: boolean;
  onChange(value?: ReleaseOption): void;
}) {
  const [options, setOptions] = useState<ReleaseOption[]>([]);
  const [offset, setOffset] = useState(0);
  const [next, setNext] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const path = '/api/workbench/agents' + (agentId ? '/' + encodeURIComponent(agentId) : '') + '/releases?';
    const query = new URLSearchParams({ workspace_id: workspaceId, offset: String(offset) });
    fetch(path + query, { signal: controller.signal, cache: 'no-store' }).then(async response => {
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || '无法获取发布版本。');
      if (!controller.signal.aborted) {
        const rows: ReleaseOption[] = data.releases;
        setOptions(old => offset ? [...old, ...rows] : rows);
        setNext(data.nextOffset);
        setError('');
      }
    }).catch(error => { if (!controller.signal.aborted) setError(message(error)); });
    return () => controller.abort();
  }, [workspaceId, agentId, offset, retry]);
  const key = (item: ReleaseOption) => item.agentId + ':' + item.version;
  const all = current && !options.some(item => key(item) === key(current)) ? [current, ...options] : options;
  return <div><select aria-label={optional ? '对照版本' : '基准发布版本'} className={field} required={!optional}
    value={current ? key(current) : ''} onChange={e => onChange(all.find(item => key(item) === e.target.value))}>
    <option value="">{optional ? '仅运行基准版本' : '请选择已发布的智能体版本'}</option>
    {all.filter(item => item.version !== exclude).map(item => <option key={key(item)} value={key(item)}>{item.label}</option>)}
  </select>
    {error && <span role="alert" className="text-sm text-destructive">{error} <button type="button" onClick={() => setRetry(retry + 1)}>重试</button></span>}
    {next !== null && <button type="button" className="mt-1 text-sm text-primary" onClick={() => setOffset(next)}>加载更多版本</button>}
  </div>;
}

export function SuiteEditor({ workspaceId, suite, baseline, fromChat=false }: { workspaceId: string; suite?: Suite; baseline?: ReleaseOption; fromChat?:boolean }) {
  const router = useRouter();
  const [name, setName] = useState(suite?.definition.name ?? '');
  const [release, setRelease] = useState(baseline);
  const [cases, setCases] = useState<Sample[]>(suite?.definition.cases ?? [newCase()]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  function update(index: number, patch: Partial<Sample>) {
    setCases(items => items.map((item, i) => i === index ? { ...item, ...patch } : item));
  }
  async function save() {
    if (!release) return;
    setBusy(true); setNotice('');
    try {
      const definition: SuiteDefinition = { name, agentId: release.agentId, baselineVersion: release.version, cases };
      const response = await submit<{ suite: Suite }>(workspaceId, suite ? '/' + suite.id : '', suite ? 'PATCH' : 'POST',
        suite ? { revision: suite.revision, definition } : definition);
      router.push('/workbench/evaluations?' + new URLSearchParams({ workspace_id: workspaceId, suite_id: response.suite.id }));
      router.refresh();
    } catch (error) { setNotice(message(error)); } finally { setBusy(false); }
  }
  return <form onSubmit={event => { event.preventDefault(); void save(); }}>
    <fieldset disabled={busy} className="space-y-4">
      <ChatSamplePicker key={fromChat ? 'from-chat' : 'editor'} workspaceId={workspaceId} initiallyOpen={fromChat} disabled={cases.length >= budget.cases}
        onImport={({sample,release:origin,clipped})=>{
          setName(current => current.trim() ? current : sample.title);
          setRelease(current => current ?? origin);
          setCases(items => {
            if (items.length >= budget.cases) return items;
            const empty = items.length === 1 && JSON.stringify(items[0]) === JSON.stringify(newCase());
            return empty ? [sample] : [...items, sample];
          });
          setNotice(clipped ? '已复制有长度限制的节选。请核对指令、材料和期望检查后保存。' : '已复制到草稿，请核对并保存评测集。');
        }}/>
      <label className="block text-sm">评测集名称<input className={field} value={name} maxLength={80} required onChange={e => setName(e.target.value)} /></label>
      <div className="text-sm">基准发布版本<ReleaseSelect workspaceId={workspaceId} current={release} onChange={setRelease} /></div>
      {cases.map((sample, i) => <fieldset key={i} className="space-y-3 rounded-lg border p-4 text-sm">
        <legend className="px-1 font-semibold">样本 {i + 1}</legend>
        <label className="block">样本名称<input className={field} value={sample.title} maxLength={80} required onChange={e => update(i, { title: e.target.value })} /></label>
        <label className="block">指令<textarea className={field} rows={2} value={sample.instruction} maxLength={budget.instruction} required onChange={e => update(i, { instruction: e.target.value })} /></label>
        <label className="block">输入材料<textarea className={field} rows={2} value={sample.context} maxLength={budget.context} onChange={e => update(i, { context: e.target.value })} /></label>
        <p className="font-medium">期望检查</p>
        {sample.checks.map((check, j) => <div key={j} className="grid items-start gap-2 sm:grid-cols-[8rem_1fr_auto]">
          <select className={field} aria-label={`样本 ${i + 1} 检查 ${j + 1} 类型`} value={check.kind}
            onChange={e => update(i, { checks: sample.checks.map((c, k) => k === j ? { ...c, kind: e.target.value as typeof c.kind } : c) })}>
            {Object.entries(checkLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
          <textarea className={field} rows={1} aria-label={`检查 ${j + 1} 的期望文本`} required maxLength={budget.expected} value={check.value}
            onChange={e => update(i, { checks: sample.checks.map((c, k) => k === j ? { ...c, value: e.target.value } : c) })} />
          <button type="button" className={secondary} disabled={sample.checks.length <= 1} onClick={() => update(i, { checks: sample.checks.filter((_, k) => k !== j) })}>移除检查</button>
        </div>)}
        <div className="flex gap-4 text-sm text-primary">
          <button type="button" disabled={sample.checks.length >= budget.checks} onClick={() => update(i, { checks: [...sample.checks, { kind: 'contains', value: '' }] })}>添加检查</button>
          <button type="button" disabled={cases.length <= 1} onClick={() => setCases(cases.filter((_, k) => k !== i))}>移除样本</button>
        </div>
      </fieldset>)}
      <div className="flex flex-wrap gap-2"><button type="button" className={secondary} disabled={cases.length >= budget.cases} onClick={() => setCases([...cases, newCase()])}>添加样本（{cases.length}/{budget.cases}）</button>
        <button className={primary} disabled={!release}>保存评测集</button></div>
    </fieldset>
    {notice && <p role="alert" className="mt-2 text-sm text-destructive">{notice}</p>}
  </form>;
}

export function StartRun({ workspaceId, actorId, suite, baseline }: { workspaceId: string; actorId: string; suite: Suite; baseline: ReleaseOption }) {
  const router = useRouter();
  const [candidate, setCandidate] = useState<ReleaseOption>();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  async function run() {
    setBusy(true); setNotice('');
    try {
      // Preserve a submit key across reloads when the acknowledgement is lost.
      const key = JSON.stringify(['evaluation-submit', workspaceId, actorId, suite.id, suite.revision, candidate?.version]);
      const requestKey = sessionStorage.getItem(key) ?? crypto.randomUUID();
      sessionStorage.setItem(key, requestKey);
      const data = await submit<{ run: { id: string } }>(workspaceId, '/' + suite.id + '/runs', 'POST',
        { revision: suite.revision, candidateVersion: candidate?.version ?? null, requestKey });
      sessionStorage.removeItem(key);
      router.push('/workbench/evaluations?' + new URLSearchParams({ workspace_id: workspaceId, suite_id: suite.id, run_id: data.run.id }));
      router.refresh();
    } catch (error) { setNotice(message(error)); } finally { setBusy(false); }
  }
  return <form onSubmit={e => { e.preventDefault(); void run(); }}><fieldset disabled={busy} className="space-y-3 text-sm">
    <div>对照版本<ReleaseSelect workspaceId={workspaceId} agentId={baseline.agentId} exclude={baseline.version} current={candidate} optional onChange={setCandidate} /></div>
    <p className="text-muted-foreground">{suite.definition.cases.length} 个样本 × {candidate ? 2 : 1} 个版本，共 {suite.definition.cases.length * (candidate ? 2 : 1)} 次智能体执行，使用当前账号配额。</p>
    <button className={primary}>{busy ? '正在提交…' : candidate ? '比较两个版本' : '运行基准版本'}</button>
  </fieldset>{notice && <p role="alert" className="mt-2 text-sm text-destructive">{notice}</p>}</form>;
}
