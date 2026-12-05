'use client';
import { useState } from 'react';
import type { ReportSnapshot, ReportResult } from '@/lib/workbench/environments/reports';

export function Reports({
  workspaceId,
  connection,
  templates,
  files,
}: {
  workspaceId: string;
  connection: string;
  templates: { id: string; sha256: string }[];
  files: string[];
}) {
  const candidates = files.filter((f) => /\.(csv|json)$/i.test(f));
  const [template, setTemplate] = useState(templates[0]?.id ?? ''),
    [selected, setSelected] = useState('');
  const file = candidates.includes(selected) ? selected : (candidates[0] ?? '');
  const [snapshot, setSnapshot] = useState<ReportSnapshot | null>(null),
    [result, setResult] = useState<ReportResult | null>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [receipt, setReceipt] = useState('');
  function clear() {
    setSnapshot(null);
    setResult(null);
    setReceipt('');
    setError('');
  }
  async function request(run: boolean) {
    const command =
      run && snapshot
        ? {
            action: 'run_report',
            template,
            file,
            templateSha256: snapshot.templateSha256,
            sourceSha256: snapshot.sourceSha256,
          }
        : { action: 'report_snapshot', template, file };
    setBusy(true);
    clear();
    try {
      const response = await fetch(
        '/api/workbench/environments?' + new URLSearchParams({ workspace_id: workspaceId }),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          cache: 'no-store',
          body: JSON.stringify({ id: connection, requestId: crypto.randomUUID(), command }),
        },
      );
      const data = await response.json();
      if (!response.ok) throw Error('报表读取失败，请核对模板、文件列及当前连接，再重新核对文件版本。');
      setSnapshot(data.result);
      if (run) setResult(data.result);
      setReceipt(data.receipt);
    } catch (e) {
      setError(e instanceof Error ? e.message : '报表读取失败。');
    } finally {
      setBusy(false);
    }
  }
  const ready = snapshot?.file === file && snapshot?.template === template;
  const btn = 'rounded border px-3 py-1.5 text-sm';
  return (
    <section aria-label="业务报表" className="space-y-3 rounded-xl border bg-card p-4">
      <h2 className="font-semibold">业务报表</h2>
      <fieldset disabled={busy} className="flex flex-wrap items-end gap-3">
        <label className="grid gap-1 text-sm">
          已注册模板
          <select
            className={btn}
            value={template}
            onChange={(e) => {
              setTemplate(e.target.value);
              clear();
            }}
          >
            {templates.map((t) => (
              <option key={t.id}>{t.id}</option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          挂载表格
          <select
            className={btn}
            value={file}
            onChange={(e) => {
              setSelected(e.target.value);
              clear();
            }}
          >
            {!file && <option value="">请先点击“查看文件”</option>}
            {candidates.map((f) => (
              <option key={f}>{f}</option>
            ))}
          </select>
        </label>
        <button className={btn} disabled={!file} onClick={() => request(false)}>
          核对文件版本
        </button>
        <button className={btn} disabled={!ready} onClick={() => request(true)}>
          生成汇总报表
        </button>
      </fieldset>
      {busy && <p role="status">正在读取报表…</p>}
      {error && <p role="alert">{error}</p>}
      {ready && snapshot && (
        <p className="text-sm">
          输入 {snapshot.sourceRows} 行 · 汇总列 {snapshot.columns.join('、')}
        </p>
      )}
      {ready && result && (
        <>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr>
                  {result.columns.map((c) => (
                    <th key={c} className="p-2">
                      {c}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {result.rows.map((row, i) => (
                  <tr key={i}>
                    {row.map((v, j) => (
                      <td key={j} className="border-t p-2">
                        {v === null ? '—' : String(v)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="break-all text-xs">汇总结果 {result.rows.length} 行</p>
        </>
      )}
      {ready && snapshot && (
        <details className="break-all text-xs text-muted-foreground">
          <summary className="cursor-pointer">技术明细</summary>
          <p>模板 SHA-256 {snapshot.templateSha256}</p>
          <p>文件 SHA-256 {snapshot.sourceSha256}</p>
          {result && <p>结果 SHA-256 {result.resultSha256}</p>}
          <p>读取编号 {receipt}</p>
        </details>
      )}
    </section>
  );
}
