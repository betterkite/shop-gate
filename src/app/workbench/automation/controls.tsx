'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import type { Schedule } from '@/lib/workbench/automation/schedule';
import type { ConnectionChoice, FlowChoice } from '@/lib/workbench/automation/types';

const days = ['日', '一', '二', '三', '四', '五', '六'];
const field = 'mt-1.5 w-full rounded-lg border border-input bg-background px-3 py-2 text-sm';
const caption = 'text-sm text-muted-foreground';

async function post(workspaceId: string, planId: string, data: unknown) {
  const url = '/api/workbench/automation' + (planId ? '/' + encodeURIComponent(planId) : '')
    + '?' + new URLSearchParams({ workspace_id: workspaceId });
  const response = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.message || '提交失败，请重试');
  return payload;
}

function ScheduleFields({ value, change }: { value: Schedule; change: (value: Schedule) => void }) {
  return <fieldset className="space-y-3">
    <legend className="font-medium">触发规则</legend>
    <div className="grid gap-3 sm:grid-cols-2">
      <label>重复方式<select className={field} value={value.kind} onChange={e => change(e.target.value === 'interval'
        ? { kind: 'interval', minutes: 60, timezone: value.timezone }
        : { kind: 'weekly', time: '09:00', days: [1, 2, 3, 4, 5], timezone: value.timezone })}>
        <option value="interval">固定间隔</option><option value="weekly">按星期与时刻</option>
      </select></label>
      <label>时区<input className={field} list="automation-timezones" maxLength={80} required
        value={value.timezone} onChange={e => change({ ...value, timezone: e.target.value })} />
        <datalist id="automation-timezones">{['Asia/Shanghai', 'Asia/Hong_Kong', 'Asia/Tokyo', 'UTC', 'Europe/London', 'America/New_York']
          .map(zone => <option key={zone}>{zone}</option>)}</datalist></label>
    </div>
    {value.kind === 'interval'
      ? <label className="block">每隔多少分钟<input type="number" className={field} required min={1} max={525600}
        value={value.minutes || ''} onChange={e => change({ ...value, minutes: Number(e.target.value) })} /></label>
      : <><label className="block">当地时间<input type="time" className={field} required value={value.time}
          onChange={e => change({ ...value, time: e.target.value })} /></label>
        <div className="flex flex-wrap gap-2">{[1, 2, 3, 4, 5, 6, 0].map(day => <label key={day}
          className="inline-flex items-center gap-1 rounded-md border px-2 py-1.5"><input type="checkbox"
            checked={value.days.includes(day)} onChange={e => change({ ...value,
              days: e.target.checked ? [...value.days, day] : value.days.filter(d => d !== day) })} />周{days[day]}</label>)}</div></>}
    <p className={caption}>错过多个时点时合并执行一次。已有运行时，下一次触发会记为跳过。</p>
  </fieldset>;
}

type FormProps = { workspaceId: string; flows: FlowChoice[]; connections: ConnectionChoice[]; canDeliver: boolean;
  edit?: { id: string; schedule: Schedule } };

export function PlanForm({ workspaceId, flows, connections, canDeliver, edit }: FormProps) {
  const router = useRouter();
  const [schedule, setSchedule] = useState<Schedule>(edit?.schedule ?? { kind: 'interval', minutes: 60, timezone: 'Asia/Shanghai' });
  const [busy, setBusy] = useState(false);
  const requestId = useRef<string | null>(null);
  const [error, setError] = useState('');
  const query = new URLSearchParams({ workspace_id: workspaceId });
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    setBusy(true); setError('');
    const data = new FormData(e.currentTarget);
    try {
      if (schedule.kind === 'weekly' && !schedule.days.length) throw new Error('请至少选择一天');
      const flow = flows[Number(data.get('flow'))];
      requestId.current ??= crypto.randomUUID();
      const body = edit ? { action: 'reschedule', schedule } : {
        request_id: requestId.current, name: data.get('name'), input: data.get('input'), flow_id: flow.flow_id, version: flow.version,
        connection_id: data.get('connection') || null, schedule,
      };
      const { plan } = await post(workspaceId, edit?.id ?? '', body);
      router.push('/workbench/automation?' + new URLSearchParams({ workspace_id: workspaceId, plan_id: plan.id }));
      router.refresh();
    } catch (err) { setError(err instanceof Error ? err.message : '提交失败'); }
    finally { setBusy(false); }
  }
  return <form onSubmit={submit} className="platform-card max-w-2xl space-y-5 p-5 text-sm">
    <h2 className="text-lg font-semibold">{edit ? '修改触发规则' : '新建计划'}</h2>
    {!edit && <>
      <label className="block">计划名称<input name="name" className={field} maxLength={100} required /></label>
      <label className="block">已发布工作流<select name="flow" className={field} defaultValue="" required>
        <option value="" disabled>选择工作流及固定版本</option>
        {flows.map((flow, i) => <option key={flow.flow_id + '/' + flow.version} value={i}>{flow.name} · v{flow.version}</option>)}
      </select></label>
      {!flows.length && <Link className="text-primary underline" href={'/workbench/flows?' + query}>前往发布工作流</Link>}
      <label className="block">运行输入<textarea name="input" className={field} rows={3} maxLength={32000} /></label>
      <label className="block">完成后投递至<select name="connection" className={field} defaultValue="" disabled={!canDeliver}>
        <option value="">仅保存运行结果</option>
        {connections.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select></label>
      {canDeliver && !connections.length && <Link className="text-primary underline" href={'/workbench/connections?' + query}>管理投递连接</Link>}
    </>}
    <ScheduleFields value={schedule} change={setSchedule} />
    {error && <p role="alert" className="text-destructive">{error}</p>}
    <Button type="submit" disabled={busy || (!edit && !flows.length)}>{busy ? '正在保存…' : edit ? '保存规则' : '启用计划'}</Button>
  </form>;
}

export function Action({ workspaceId, planId, action, runId, revision, uncertain, children }: {
  workspaceId: string; planId: string; action: 'pause' | 'resume' | 'run' | 'retry'; runId?: string;
  revision?: number; uncertain?: boolean; children: React.ReactNode;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const requestId = useRef<string | null>(null);
  const [error, setError] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  async function execute() {
    if (busy) return;
    setBusy(true); setError('');
    try {
      if (action === 'run') requestId.current ??= crypto.randomUUID();
      await post(workspaceId, planId, { action, request_id: requestId.current ?? undefined,
        run_id: runId, revision, confirmed_undelivered: uncertain ? confirmed : undefined });
      requestId.current = null;
      router.refresh();
    } catch (err) { setError(err instanceof Error ? err.message : '操作失败'); }
    finally { setBusy(false); }
  }
  return <div className="space-y-1">
    {uncertain && <label className="mr-2 inline-flex items-center gap-2 text-sm">
      <input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />已核实目标渠道尚未收到结果
    </label>}
    <Button type="button" variant="outline" size="sm" disabled={busy || (uncertain && !confirmed)} onClick={execute}>
      {busy ? '正在提交…' : children}</Button>
    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
  </div>;
}

export function Refresh({ active }: { active: boolean }) {
  const router = useRouter();
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => { if (!document.hidden) router.refresh(); }, 5000);
    return () => clearInterval(timer);
  }, [active, router]);
  return <Button type="button" size="sm" variant="ghost" onClick={() => router.refresh()}>刷新记录</Button>;
}
