'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { Suite } from '@/lib/workbench/evaluations/contracts';
import type { SkillCandidate } from '@/lib/workbench/library/skill-loading/contracts';

export function SkillTrialForm({
  workspaceId,
  actorId,
  suite,
}: {
  workspaceId: string;
  actorId: string;
  suite: Suite;
}) {
  const router = useRouter(),
    [items, setItems] = useState<SkillCandidate[]>([]),
    [selected, setSelected] = useState('');
  const [offset, setOffset] = useState(0),
    [next, setNext] = useState<number | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const qs = new URLSearchParams({ workspace_id: workspaceId }).toString(),
    path = '/api/workbench/library/skill-candidates?' + qs;
  useEffect(() => {
    const controller = new AbortController();
    void fetch(path + '&offset=' + offset, { signal: controller.signal, cache: 'no-store' })
      .then(async (res) => {
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);
        if (!controller.signal.aborted) {
          setItems(data.items);
          setNext(data.nextOffset);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('候选包列表载入失败。');
      });
    return () => controller.abort();
  }, [path, offset]);
  async function upload(file: File) {
    setBusy(true);
    setError('');
    try {
      if (file.size > 5 * 1024 * 1024) throw new Error('候选 tgz 最大 5 MiB。');
      const res = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/gzip' },
        body: file,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setItems((prev) => [data, ...prev.filter((v) => v.id !== data.id)]);
      setSelected(data.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : '上传失败。');
    } finally {
      setBusy(false);
    }
  }
  async function compare() {
    setBusy(true);
    setError('');
    try {
      const key = JSON.stringify(['skill-trial', workspaceId, actorId, suite.id, suite.revision, selected]);
      const requestKey = sessionStorage.getItem(key) ?? crypto.randomUUID();
      sessionStorage.setItem(key, requestKey);
      const res = await fetch('/api/workbench/evaluations/' + suite.id + '/runs?' + qs, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          revision: suite.revision,
          candidateVersion: null,
          skillCandidateId: selected,
          requestKey,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '提交失败。');
      sessionStorage.removeItem(key);
      router.push(
        '/workbench/evaluations?' +
          new URLSearchParams({ workspace_id: workspaceId, suite_id: suite.id, run_id: data.run.id }),
      );
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : '提交失败。');
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="mt-4 rounded-lg border p-3">
      <summary className="cursor-pointer font-medium">候选 Skill 包行为对照</summary>
      <fieldset disabled={busy} className="mt-3 space-y-3 text-sm">
        <p>
          两组使用相同的助手版本、样本和评分，仅启用该助手已授权的本次材料工具。候选组替换同名技能或额外装载候选包。候选说明和样本将发给该版本配置的模型，使用当前账号配额。
        </p>
        <label className="block">
          上传私有候选 tgz
          <input
            type="file"
            accept=".tgz,.gz"
            className="block"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) void upload(f);
            }}
          />
        </label>
        <select
          aria-label="我的候选包"
          value={selected}
          className="w-full rounded border bg-background p-2"
          onChange={(e) => setSelected(e.target.value)}
        >
          <option value="">选择候选包</option>
          {items.map((v) => (
            <option key={v.id} value={v.id}>
              {v.skillId} · {v.digest.slice(0, 16)}
            </option>
          ))}
        </select>
        <div className="flex gap-3">
          {offset > 0 && (
            <button
              type="button"
              onClick={() => {
                setSelected('');
                setOffset(Math.max(0, offset - 20));
              }}
            >
              上一页
            </button>
          )}
          {next !== null && (
            <button
              type="button"
              onClick={() => {
                setSelected('');
                setOffset(next);
              }}
            >
              下一页
            </button>
          )}
        </div>
        <button
          type="button"
          disabled={!selected}
          className="rounded bg-primary px-3 py-2 text-primary-foreground"
          onClick={() => void compare()}
        >
          运行 {2 * suite.definition.cases.length} 项模型对照
        </button>
      </fieldset>
      {error && (
        <p role="alert" className="mt-2 text-sm">
          {error}
        </p>
      )}
    </details>
  );
}
