'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { stageLabels } from '@/lib/workbench/agents/contracts';
import { checkLabels, compareCells, type Report } from '@/lib/workbench/evaluations/contracts';

const usageSourceLabel = { provider: '服务商回报', estimated: '估算', cache_estimated: '服务商回报，缓存为估算', mixed: '回报与估算混合' };
const stateLabel = { queued: '排队中', running: '运行中', scored: '已评分', error: '执行失败' };
export function RunReport({ workspaceId, initial }: { workspaceId: string; initial: Report }) {
  const router = useRouter();
  const [report, setReport] = useState(initial);
  const [error, setError] = useState('');
  const complete = report.cells.every(c => c.state === 'scored' || c.state === 'error');
  useEffect(() => {
    if (complete) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const url = `/api/workbench/evaluations/${initial.suiteId}/runs/${initial.id}?` + new URLSearchParams({ workspace_id: workspaceId });
        const response = await fetch(url, { cache: 'no-store', signal: controller.signal });
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || '获取评测进度失败。');
        if (controller.signal.aborted) return;
        const next: Report = data.report;
        setReport(next); setError('');
        if (next.cells.every(cell => cell.state === 'scored' || cell.state === 'error')) { router.refresh(); return; }
      } catch (error) {
        if (controller.signal.aborted) return;
        setError(error instanceof Error ? error.message : '获取进度失败。');
      }
      timer = setTimeout(poll, 4000);
    };
    timer = setTimeout(poll, 2000);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [workspaceId, initial.suiteId, initial.id, complete, router]);
  const { snapshot, cells } = report;
  const targets = snapshot.releases.length;
  const finished = cells.filter(c => c.state === 'scored' || c.state === 'error').length;
  return <section className="min-w-0 space-y-4 rounded-xl border bg-card p-5">
    <div><h2 className="text-lg font-semibold">运行报告 · {snapshot.suite.name}</h2>
      <p className="mt-1 text-sm text-muted-foreground">修订 {report.revision} · {complete ? '已结束' : '进行中'} · 已处理 {finished}/{cells.length} 项 · 最多 {snapshot.maxModelTurns} 个模型轮次</p></div>
    {snapshot.skillTrial && <p className="break-all text-sm">候选包 {snapshot.skillTrial.skillId} · SHA-256 {snapshot.skillTrial.digest}</p>}
    <div className="grid gap-2 sm:grid-cols-2">{snapshot.releases.map((release, n) => {
      const evaluated = cells.filter(cell => cell.ordinal % targets === n);
      const calls = evaluated.flatMap(cell => cell.calls ?? []);
      const models = [...new Set(calls.map(call => call.reportedModel || call.model))];
      const metered = evaluated.flatMap(cell => cell.recordedTokens == null ? [] : [cell.recordedTokens]);
      const scored = evaluated.filter(cell => cell.state === 'scored');
      const avg = scored.length ? (scored.reduce((sum, c) => sum + c.score!, 0) / scored.length).toFixed(1) : '—';
      return <div key={n + ':' + release.version} className="rounded-lg bg-muted p-3 text-sm">
        <h3 className="font-semibold">{n ? snapshot.skillTrial ? '候选包' : '对照' : '基准'} · {release.label}</h3>
        <p className="mt-1">已评分 {scored.length} · 通过 {scored.filter(c => c.score === 100).length} · 执行失败 {evaluated.filter(c => c.state === 'error').length}</p>
        <p>已评分样本均分 {avg}</p>
        <p>调用模型 · {models.join('、') || '未知'}</p>
        <p>台账已记录的 Token · {metered.length ? metered.reduce((sum, count) => sum + count, 0).toLocaleString() : '未知'}
          {metered.length > 0 && '（' + metered.length + '/' + evaluated.length + ' 项有记录）'}</p></div>;
    })}</div>
    <p className="text-xs text-muted-foreground">每项检查等权，按通过比例计 0–100 分。文本逐字匹配，区分大小写。执行失败的样本单独计数。</p>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {snapshot.suite.cases.map((sample, i) => {
      const pair = cells.slice(i * targets, (i + 1) * targets);
      const diff = targets === 2 ? compareCells(pair[0], pair[1]) : null;
      return <article className="space-y-3 border-t pt-4" key={i}><h3 className="font-semibold">{i + 1}. {sample.title}</h3>
        <details className="text-sm"><summary className="cursor-pointer text-primary">查看本次输入与期望</summary>
          <p className="mt-2 whitespace-pre-wrap break-words">{sample.instruction}</p>
          {sample.context && <pre className="my-2 whitespace-pre-wrap break-words rounded-lg bg-muted p-2 font-sans">{sample.context}</pre>}
          <ul className="mt-2 list-inside list-disc">{sample.checks.map((c, j) => <li className="whitespace-pre-wrap break-words" key={j}>{checkLabels[c.kind]}「{c.value}」</li>)}</ul>
        </details>
        <div className={'grid gap-2 ' + (targets === 2 ? 'sm:grid-cols-2' : '')}>{pair.map((cell, n) => <div key={cell.ordinal} className="min-w-0 rounded-lg border p-3 text-sm">
          <p className="font-medium">{snapshot.skillTrial && (n ? '候选包 · ' : '基准 · ')}v{snapshot.releases[n].version} · {cell.state === 'scored' ? cell.score + ' 分' : stateLabel[cell.state]}</p>
          {cell.output !== null && <p className="my-2 whitespace-pre-wrap break-words">{cell.output}</p>}
          {cell.failure && <p className="mt-1 text-destructive">失败原因 · {cell.failure}</p>}
          {cell.recordedTokens != null && <p>操作台账累计 · {cell.recordedTokens.toLocaleString()} Token</p>}
          {cell.calls?.length ? <ul className="my-1 space-y-1 text-xs">{cell.calls.map((call,k)=><li key={k}>
            {stageLabels[call.stage]} · 第 {call.turn} 轮，第 {call.attempt} 次尝试 · 调用模型 {call.model}
            {call.reportedModel ? ' · 适配器响应模型 ' + call.reportedModel : ' · 响应模型未知'}
            {call.inputTokens === undefined ? ' · 用量未知' : ' · 用量来源 ' + (call.usageSource ? usageSourceLabel[call.usageSource] : '未知') + ' · 输入 ' + call.inputTokens + ' / 输出 ' + call.outputTokens}
            {call.cachedInputTokens !== undefined && ' / 缓存命中 ' + call.cachedInputTokens}
          </li>)}</ul> : (cell.state === 'scored' || cell.state === 'error') && <p className="text-xs text-muted-foreground">逐次调用记录缺失或不可见，模型和逐次用量未知。</p>}
          {cell.checks && <ul className="space-y-1 text-xs">{cell.checks.map((pass, j) => <li key={j} className={pass ? 'text-muted-foreground' : 'text-destructive'}>
            {pass ? '通过' : '未通过'} · {checkLabels[sample.checks[j].kind]}「{sample.checks[j].value}」</li>)}</ul>}
        </div>)}</div>
        {diff && <p className="rounded-lg bg-accent px-3 py-2 text-sm">对照得分变化 {diff.scoreDelta > 0 ? '+' : ''}{diff.scoreDelta} 分 ·
          {diff.textDifference ? ' 答复文本有变化' : ' 答复文本相同'} · {diff.changedChecks.length ? '检查结果变化：' + diff.changedChecks.map(j => j + 1).join('、') : '检查结果相同'}</p>}
        {diff?.textDifference && <details className="text-sm"><summary className="cursor-pointer text-primary">查看答复变化片段</summary>
          <div className="mt-2 grid gap-2 sm:grid-cols-2">
            <div className="rounded-lg bg-muted p-3"><strong>基准片段</strong><p className="whitespace-pre-wrap break-words">{diff.textDifference.before || '（空）'}</p></div>
            <div className="rounded-lg bg-accent p-3"><strong>对照片段</strong><p className="whitespace-pre-wrap break-words">{diff.textDifference.after || '（空）'}</p></div>
          </div></details>}
        {targets === 2 && !diff && <p className="text-sm text-muted-foreground">两组均取得评分后可比较差异。</p>}
      </article>;
    })}
  </section>;
}
