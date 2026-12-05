'use client';
import { useEffect, useState } from 'react';
type Binding = { id: string; name: string; method: string };
export function ConnectionGrants({
  workspace,
  selected,
  change,
}: {
  workspace: string;
  selected: string[];
  change: (ids: string[]) => void;
}) {
  const [rows, setRows] = useState<Binding[]>([]),
    [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/workbench/agents/tool-connections?' + new URLSearchParams({ workspace_id: workspace }), {
      signal: controller.signal,
      cache: 'no-store',
    })
      .then(async (r) => {
        const body = await r.json();
        if (!r.ok) throw Error(body.message);
        setRows(body.sources);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : '数据源暂不可用。');
      });
    return () => controller.abort();
  }, [workspace]);
  return (
    <fieldset className="space-y-2">
      <legend className="font-medium">允许助手读取的经营数据源</legend>
      {!rows.length && (
        <p className="text-sm text-muted-foreground">
          {error || '请先在连接器中启用数据服务、MCP 工具、OpenAPI 操作或表格运行环境。'}
        </p>
      )}
      {rows.map((r) => (
        <label className="flex items-center gap-2 text-sm" key={r.id}>
          <input
            type="checkbox"
            checked={selected.includes(r.id)}
            disabled={!selected.includes(r.id) && selected.length >= 8}
            onChange={(e) =>
              change(e.target.checked ? [...selected, r.id] : selected.filter((id) => id !== r.id))
            }
          />
          {r.name} <span className="text-muted-foreground">{r.method}</span>
        </label>
      ))}
      {selected
        .filter((id) => !rows.some((r) => r.id === id))
        .map((id) => (
          <button
            key={id}
            type="button"
            className="text-sm underline"
            onClick={() => change(selected.filter((value) => value !== id))}
          >
            移除当前不可用的绑定 {id.slice(0, 8)}
          </button>
        ))}
    </fieldset>
  );
}
