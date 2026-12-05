'use client';

import Link from 'next/link';
import { FlowMap } from './flow-map';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { isTerminal, type RunDetail } from '@/lib/workbench/flows/types';
import { btn, caption, card, displayTime, field, flowApi, href, kinds, primary, states } from './view';

type Props = { workspaceId: string; actorId: string; canRun: boolean; run: RunDetail };
const material = 'max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted px-3 py-2 text-sm';

export function RunPanel({ workspaceId, actorId, canRun, run }: Props) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notes, setNotes] = useState<Record<string,string>>({});
  const [historyNode, setHistoryNode] = useState('');
  const events = historyNode ? run.events.filter(event => event.nodeId === historyNode) : run.events;
  const running = run.progress.filter(p => p.status === 'running').length;
  const rerunKey = useRef('');
  const terminal = isTerminal(run.status);
  const done = run.progress.filter(p => p.status === 'completed').length;

  useEffect(() => {
    if (terminal) return;
    const timer = setInterval(() => { if (document.visibilityState === 'visible') router.refresh(); }, 3500);
    return () => clearInterval(timer);
  }, [terminal, router]);

  async function action(name: 'cancel' | 'rerun' | 'approve' | 'reject', nodeId?: string) {
    setBusy(true); setError('');
    try {
      if (name === 'rerun' && !rerunKey.current) rerunKey.current = crypto.randomUUID();
      const result = await flowApi<{ id: string }>(workspaceId, '/runs/' + encodeURIComponent(run.id) + '/actions', 'POST',
        { action: name, nodeId, note: nodeId ? notes[nodeId] ?? '' : undefined, idempotencyKey: name === 'rerun' ? rerunKey.current : undefined });
      if (name === 'rerun') router.push(href(workspaceId, { run_id: result.id }));
      router.refresh();
    } catch (e) { setError(e instanceof Error ? e.message : '操作未完成'); }
    finally { setBusy(false); }
  }
  return <div className="space-y-4">
    <section className={card}><div className="flex flex-wrap items-start justify-between gap-3">
      <div className="space-y-1"><h2 className="text-xl font-semibold">{run.name} <span className={caption}>v{run.version}</span></h2>
        <p className={caption}>{displayTime(run.createdAt)} · 发起人 {run.actorId}</p></div>
      <span className="rounded-full bg-accent px-3 py-1 text-sm font-medium text-accent-foreground">{states[run.status]}</span></div>
      <div><p className={caption}>节点完成 {done} / {run.nodes.length}{running > 1 && ` · ${running} 个步骤并行执行中`}</p>
        <progress className="h-2 w-full accent-primary" aria-label="节点完成进度" value={done} max={run.nodes.length} /></div>
      <details open><summary className="cursor-pointer text-sm font-medium">本次任务输入</summary><pre className={material}>{run.input || '（空）'}</pre></details>
      {run.output !== null && <div><h3 className="mb-1 font-medium">最终成果</h3><pre className={material}>{run.output || '（空）'}</pre></div>}
      <div className="flex flex-wrap items-center gap-2">
        {canRun && <button disabled={busy} className={terminal ? primary : btn + ' text-destructive'}
          onClick={() => action(terminal ? 'rerun' : 'cancel')}>{terminal ? '按原版本重新运行' : '取消运行'}</button>}
        {run.rerunOf && <Link className={btn} href={href(workspaceId, { run_id: run.rerunOf })}>查看上次运行</Link>}
        <Link className={btn} href={href(workspaceId,{ flow_id: run.flowId })}>查看流程</Link>
        {run.rerunOf && <Link className={btn} href={href(workspaceId,{ run_id: run.rerunOf })}>原运行记录</Link>}
      </div>
      {terminal && canRun && <p className={caption}>重新运行会创建新任务，使用原输入重新执行全部步骤。</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </section>
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
      <section className={card}><h2 className="font-semibold">节点进度</h2>
        <FlowMap nodes={run.nodes} progress={run.progress} />
        {run.nodes.map(node => {
          const progress = run.progress.find(p => p.id === node.id)!;
          const dependencies = node.dependsOn.map(id => run.nodes.find(n => n.id === id)!);
          return <article key={node.id} id={'flow-node-' + node.id} tabIndex={-1} className="space-y-2 rounded-xl border p-3">
            <div className="flex items-center justify-between gap-2"><h3 className="font-medium">{node.name}</h3>
              <span className="text-sm text-primary">{states[progress.status]}</span></div>
            <p className={caption}>{kinds[node.kind]} · {dependencies.length ? '依赖 ' + dependencies.map(n => n.name).join('、') : '直接使用任务输入'}</p>
            {node.kind === 'agent' && <p className={caption}>{node.role && node.role + ' · '}智能体 {node.agentId} · v{node.version}</p>}
            {node.kind === 'agent' && <Link className={btn} href={href(workspaceId, { run_id: run.id, node_id: node.id })}>查看节点子会话</Link>}
            {node.kind === 'connector' && <p className={caption}>连接 {node.connectionId}</p>}
            {(node.kind === 'review' || node.kind === 'agent') && <p className="whitespace-pre-wrap text-sm">{node.instruction}</p>}
            {node.kind === 'review' && <p className={caption}>{node.assignee ? '指定成员 ' + node.assignee : '由有运行权限的成员审批'}</p>}
            {progress.output !== undefined && <details><summary className="cursor-pointer text-sm">节点结果</summary><pre className={material}>{progress.output || '（空）'}</pre></details>}
            {node.kind === 'review' && progress.status === 'waiting' && <>
              {!dependencies.length && <details open><summary className="cursor-pointer text-sm">待审材料 · 本次任务输入</summary>
                <pre className={material}>{run.input || '（空）'}</pre></details>}
              {dependencies.map(n => <details open key={n.id}><summary className="cursor-pointer text-sm">待审材料 · {n.name}</summary>
                <pre className={material}>{run.progress.find(p => p.id === n.id)?.output || '（空）'}</pre></details>)}
              {canRun && (!node.assignee || node.assignee === actorId) && <fieldset disabled={busy} className="space-y-2">
                <label className="block text-sm">审核意见（选填）<textarea className={field} rows={2} maxLength={1000}
                  value={notes[node.id] || ''} onChange={e => setNotes({ ...notes, [node.id]: e.target.value })} /></label>
                <div className="flex gap-2"><button className={primary} onClick={() => action('approve',node.id)}>审核通过</button>
                  <button className={btn} onClick={() => action('reject',node.id)}>退回并结束</button></div>
              </fieldset>}
            </>}
          </article>;
        })}
      </section>
      <aside className={card}><h2 className="font-semibold">执行历史</h2>
        <label className="block text-sm">筛选步骤活动
          <select className={field} value={historyNode} onChange={e => setHistoryNode(e.target.value)}>
            <option value="">全部步骤</option>
            {run.nodes.map(node => <option key={node.id} value={node.id}>{node.name}</option>)}
          </select>
        </label>
        {!events.length && <p className={caption}>此步骤尚无活动记录。</p>}
        <ol className="space-y-3">
        {events.map((event,i) => <li key={i} className="border-l-2 pl-3"><p className="text-sm font-medium">
          {event.nodeId && run.nodes.find(n => n.id === event.nodeId)?.name + ' · '}{event.detail}</p>
          <p className="break-words text-xs text-muted-foreground">{displayTime(event.createdAt)} · {event.actorId}</p></li>)}
      </ol></aside>
    </div>
  </div>;
}
