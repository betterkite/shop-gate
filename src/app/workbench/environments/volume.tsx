'use client';
import { Reports } from './reports';
import { useState } from 'react';
import type { fileRunners } from '@/lib/workbench/environments/choices';
type Runner = Awaited<ReturnType<typeof fileRunners>>[number];
type Command =
  | { action: 'list'; after?: string }
  | { action: 'read'; file: string; offset?: number }
  | { action: 'profile_file'; file: string };
type Stats = {
  name: string;
  filled: number;
  empty: number;
  numbers: number;
  min: number | null;
  max: number | null;
};
type Result = {
  files?: string[];
  next?: string | number | null;
  file?: string;
  text?: string;
  rows?: number;
  columns?: Stats[];
};
const kind = { local: '本机', ssh: 'SSH 项目', k3s: 'K3s 容器' };
const btn = 'rounded border px-3 py-1.5 text-sm';
export function Volume({ ws, runners, requireSelection = false }: { ws: string; runners: Runner[]; requireSelection?: boolean }) {
  const [runner, setRunner] = useState(requireSelection ? '' : (runners[0]?.id ?? '')),
    [files, setFiles] = useState<string[]>([]),
    [next, setNext] = useState<string | null>(null);
  const [visible, setVisible] = useState<Result | null>(null),
    [receipt, setReceipt] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const [attempted, setAttempted] = useState(false);
  async function perform(command: Command) {
    setBusy(true);
    setError('');
    try {
      const response = await fetch(
        '/api/workbench/environments?' + new URLSearchParams({ workspace_id: ws }),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: runner, requestId: crypto.randomUUID(), command }),
        },
      );
      const data = await response.json();
      if (!response.ok) throw Error(data.message || '读取未完成。');
      const result: Result = data.result;
      setReceipt(data.receipt);
      if (command.action === 'list') {
        setFiles(command.after ? files.concat(result.files ?? []) : (result.files ?? []));
        setNext(typeof result.next === 'string' ? result.next : null);
        setAttempted(true);
      } else setVisible({ ...result, file: command.file });
    } catch (e) {
      setError(e instanceof Error ? e.message : '读取未完成。');
    } finally {
      setBusy(false);
    }
  }
  const templates = runners.find((r) => r.id === runner)?.reports ?? [];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-2">
        <label className="grid gap-1 text-sm">
          已授权的项目环境
          <select
            className={btn}
            value={runner}
            disabled={busy}
            onChange={(e) => {
              setRunner(e.target.value);
              setFiles([]);
              setNext(null);
              setVisible(null);
              setReceipt('');
              setError('');
              setAttempted(false);
            }}
          >
            {!runner && <option value="">请选择已授权环境</option>}
            {runners.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name} · {kind[r.kind]}
              </option>
            ))}
          </select>
        </label>
        <button className={btn} disabled={busy || !runner} onClick={() => perform({ action: 'list' })}>
          查看文件
        </button>
      </div>
      {templates.length > 0 && (
        <Reports key={ws + runner} workspaceId={ws} connection={runner} templates={templates} files={files} />
      )}
      {error && <p role="alert">{error}</p>}
      {busy && <p role="status">正在读取…</p>}
      {files.length > 0 && (
        <ul className="divide-y rounded-xl border bg-card">
          {files.map((file) => (
            <li key={file} className="flex flex-wrap items-center justify-between gap-2 p-3">
              <span>{file}</span>
              <div className="flex gap-2">
                <button className={btn} disabled={busy} onClick={() => perform({ action: 'read', file })}>
                  查看内容
                </button>
                {/\.(csv|tsv|json)$/i.test(file) && (
                  <button
                    className={btn}
                    disabled={busy}
                    onClick={() => perform({ action: 'profile_file', file })}
                  >
                    核对列统计
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {attempted && !files.length && <p>挂载目录中没有可读取的文件。</p>}
      {next && (
        <button className={btn} disabled={busy} onClick={() => perform({ action: 'list', after: next })}>
          更多文件
        </button>
      )}
      {visible && (
        <section className="space-y-2 rounded-xl border bg-card p-4">
          <h2 className="font-semibold">{visible.file}</h2>
          {visible.text !== undefined && (
            <pre className="max-h-96 overflow-auto whitespace-pre-wrap text-sm">{visible.text}</pre>
          )}
          {typeof visible.next === 'number' && visible.file && (
            <button
              className={btn}
              disabled={busy}
              onClick={() => perform({ action: 'read', file: visible.file!, offset: Number(visible.next) })}
            >
              下一段
            </button>
          )}
          {visible.columns && (
            <>
              <p>共 {visible.rows} 行。</p>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr>
                      {['列名', '有值', '空值', '数值', '最小值', '最大值'].map((label) => (
                        <th key={label} className="p-2">
                          {label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {visible.columns.map((f) => (
                      <tr key={f.name}>
                        {[f.name, f.filled, f.empty, f.numbers, f.min ?? '—', f.max ?? '—'].map((v, i) => (
                          <td className="border-t p-2" key={i}>
                            {v}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </section>
      )}
      {receipt && <p className="break-all text-xs text-muted-foreground">读取编号 {receipt}</p>}
    </div>
  );
}
