'use client';

import { useState, type ChangeEvent } from 'react';
import {
  bundleSchema,
  byteLength,
  maxFileBytes,
  maxBundleBytes,
  maxFiles,
  validPath,
  type Bundle,
  type StudioFile,
} from '@/lib/workbench/studio/contracts';
import { button, field, message } from './client';

export function Files({
  bundle,
  onChange,
  disabled = false,
  onReading,
}: {
  bundle: Bundle;
  onChange?: (next: Bundle) => void;
  disabled?: boolean;
  onReading?: (value: boolean) => void;
}) {
  const [path, setPath] = useState(bundle.entry),
    [newPath, setNewPath] = useState(''),
    [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  const current = bundle.files.find((f) => f.path === path) ?? bundle.files[0];
  const total = bundle.files.reduce((n, f) => n + byteLength(f.content), 0);
  const locked = disabled || reading;
  function apply(next: Bundle, nextPath: string) {
    const parsed = bundleSchema.safeParse(next);
    if (!parsed.success) {
      setError('请检查文件路径、HTML 入口和大小限制。每个文件最多 96 KiB，合计最多 384 KiB。');
      return;
    }
    onChange?.(parsed.data);
    setPath(nextPath);
    setNewPath('');
    setError('');
  }
  async function importFiles(e: ChangeEvent<HTMLInputElement>) {
    const chosen = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (!chosen.length) return;
    setReading(true);
    onReading?.(true);
    try {
      if (
        chosen.length + bundle.files.length > maxFiles ||
        chosen.some((f) => !validPath(f.name) || f.size > maxFileBytes) ||
        total + chosen.reduce((n, f) => n + f.size, 0) > maxBundleBytes
      )
        throw new Error('选定文件的类型、数量或大小超出范围。');
      const added: StudioFile[] = [];
      for (const f of chosen)
        added.push({
          path: f.name,
          content: new TextDecoder('utf-8', { fatal: true }).decode(await f.arrayBuffer()),
        });
      apply({ ...bundle, files: [...bundle.files, ...added] }, added[0].path);
    } catch (err) {
      setError(message(err));
    } finally {
      setReading(false);
      onReading?.(false);
    }
  }
  return (
    <section className="grid min-w-0 content-start gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">应用文件</h2>
        <span className="text-xs text-muted-foreground">
          {bundle.files.length}/{maxFiles} 个文件 · {Math.ceil(total / 1024)}/384 KiB
        </span>
      </div>
      <label className="grid gap-1 text-sm">
        当前文件
        <select
          className={field + ' font-mono'}
          value={current.path}
          disabled={locked}
          onChange={(e) => setPath(e.target.value)}
        >
          {bundle.files.map((f) => (
            <option key={f.path} value={f.path}>
              {f.path}
              {bundle.entry === f.path ? ' · 入口' : ''}
            </option>
          ))}
        </select>
      </label>
      <textarea
        aria-label={'文件正文 ' + current.path}
        className={field + ' min-h-[23rem] resize-y whitespace-pre font-mono leading-6'}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        wrap="off"
        value={current.content}
        readOnly={!onChange || locked}
        maxLength={maxFileBytes}
        onChange={(e) =>
          onChange?.({
            ...bundle,
            files: bundle.files.map((f) => (f.path === current.path ? { ...f, content: e.target.value } : f)),
          })
        }
      />
      {onChange && (
        <details className="rounded-lg border p-3 text-sm">
          <summary className="cursor-pointer font-medium">管理文件与入口</summary>
          <fieldset disabled={locked} className="mt-3 grid gap-3">
            <label className="grid gap-1">
              HTML 入口
              <select
                className={field}
                value={bundle.entry}
                onChange={(e) => onChange({ ...bundle, entry: e.target.value })}
              >
                {bundle.files
                  .filter((f) => /\.html$/i.test(f.path))
                  .map((f) => (
                    <option key={f.path}>{f.path}</option>
                  ))}
              </select>
            </label>
            <label className="grid gap-1">
              新路径
              <input
                className={field}
                value={newPath}
                maxLength={180}
                placeholder="例如，data/sales.csv"
                onChange={(e) => setNewPath(e.target.value)}
              />
            </label>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className={button}
                disabled={!validPath(newPath)}
                onClick={() =>
                  apply({ ...bundle, files: [...bundle.files, { path: newPath, content: '' }] }, newPath)
                }
              >
                添加空文件
              </button>
              <button
                type="button"
                className={button}
                disabled={!validPath(newPath)}
                onClick={() =>
                  apply(
                    {
                      entry: current.path === bundle.entry ? newPath : bundle.entry,
                      files: bundle.files.map((f) => (f.path === current.path ? { ...f, path: newPath } : f)),
                    },
                    newPath,
                  )
                }
              >
                重命名当前文件
              </button>
              <button
                type="button"
                className={button}
                disabled={current.path === bundle.entry}
                onClick={() =>
                  apply(
                    { ...bundle, files: bundle.files.filter((f) => f.path !== current.path) },
                    bundle.entry,
                  )
                }
              >
                移出草稿
              </button>
            </div>
            <label className="grid gap-1">
              添加本地 UTF-8 文本文件
              <input
                type="file"
                accept=".html,.js,.css,.json,.csv"
                multiple
                onChange={(e) => void importFiles(e)}
              />
            </label>
          </fieldset>
        </details>
      )}
      {error && (
        <p role="alert" className="text-sm">
          {error}
        </p>
      )}
    </section>
  );
}
