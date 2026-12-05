'use client';

import { useEffect, useState } from 'react';
import { maxFileBytes, maxFiles } from '@/lib/workbench/studio/contracts';
import type { ProjectFileEntry } from '@/types/backend/files';
import { button, message, request } from './client';

export function ProjectFiles({
  ws,
  project,
  paths,
  onChange,
}: {
  ws: string;
  project: string;
  paths: string;
  onChange: (s: string) => void;
}) {
  const [dir, setDir] = useState('.'),
    [offset, setOffset] = useState(0),
    [attempt, setAttempt] = useState(0);
  const [data, setData] = useState<{ rows: ProjectFileEntry[]; more: boolean } | null>(null),
    [error, setError] = useState('');
  const selected = paths
    .split(/\r?\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  useEffect(() => {
    const controller = new AbortController();
    const q = new URLSearchParams({
      workspace_id: ws,
      project_id: project,
      path: dir,
      offset: String(offset),
    });
    request<{ rows: ProjectFileEntry[]; more: boolean }>(
      '/api/workbench/studio/files?' + q,
      undefined,
      controller.signal,
    )
      .then((r) => {
        if (!controller.signal.aborted) setData(r);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(message(e));
      });
    return () => controller.abort();
  }, [ws, project, dir, offset, attempt]);
  function open(path: string, start = 0) {
    setData(null);
    setError('');
    setOffset(start);
    setDir(path);
  }
  return (
    <section className="grid gap-2 rounded-lg border p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="break-all font-mono">{dir === '.' ? '项目根目录' : dir}</p>
        {dir !== '.' && (
          <button
            className={button}
            type="button"
            onClick={() => open(dir.split('/').slice(0, -1).join('/') || '.')}
          >
            上级目录
          </button>
        )}
      </div>
      {data?.rows.map((e) =>
        e.type === 'directory' ? (
          <button
            className="break-all text-left text-primary underline"
            type="button"
            key={e.path}
            onClick={() => open(e.path)}
          >
            {e.name}/
          </button>
        ) : (
          <label className="flex items-center gap-2 break-all" key={e.path}>
            <input
              type="checkbox"
              checked={selected.includes(e.path)}
              disabled={
                (e.size ?? 0) > maxFileBytes || (selected.length >= maxFiles && !selected.includes(e.path))
              }
              onChange={(event) =>
                onChange(
                  (event.target.checked ? [...selected, e.path] : selected.filter((p) => p !== e.path)).join(
                    '\n',
                  ),
                )
              }
            />
            {e.name} · {Math.ceil((e.size ?? 0) / 1024)} KiB
          </label>
        ),
      )}
      {data && !data.rows.length && <p>此目录没有可导入的文件。</p>}
      {!error && !data && <p role="status">正在读取目录…</p>}
      {error && (
        <div>
          <p role="alert">{error}</p>
          <button
            type="button"
            className={button}
            onClick={() => {
              setError('');
              setAttempt((n) => n + 1);
            }}
          >
            重新读取
          </button>
        </div>
      )}
      <div className="flex gap-2">
        {offset > 0 && (
          <button type="button" className={button} onClick={() => open(dir, Math.max(0, offset - 25))}>
            上一页文件
          </button>
        )}
        {data?.more && (
          <button type="button" className={button} onClick={() => open(dir, offset + 25)}>
            下一页文件
          </button>
        )}
      </div>
    </section>
  );
}
