'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useWorkspaceRoute } from '@/components/workbench/navigation-access';
import type { AgentDefinition } from '@/lib/workbench/agents/contracts';
import { stageRoutes } from '@/lib/workbench/agents/stages';
import type { SkillPin } from '@/lib/workbench/library/skill-loading/contracts';
import type { ModelConnectionView, ModelPin } from '@/lib/workbench/model-connections/contracts';

export function AgentAttachments({
  workspaceId,
  definition,
  onChange,
}: {
  workspaceId: string;
  definition: AgentDefinition;
  onChange(value: AgentDefinition): void;
}) {
  const canManageModels = useWorkspaceRoute('/workbench/model-connections');
  const [offset, setOffset] = useState(0),
    [next, setNext] = useState<number | null>(null);
  const [items, setItems] = useState<(SkillPin & { label: string })[]>([]);
  const [bindings, setBindings] = useState<ModelConnectionView[]>([]);
  const [error, setError] = useState('');
  const skills: SkillPin[] = definition.skills ?? [];
  const pins: ModelPin[] = definition.modelConnections ?? [];
  useEffect(() => {
    const controller = new AbortController();
    const load = async (path: string) => {
      const response = await fetch(path, { cache: 'no-store', signal: controller.signal });
      if (!response.ok) throw new Error('无法载入工作区可选配置。');
      return response.json();
    };
    const query = new URLSearchParams({ workspace_id: workspaceId, offset: String(offset) });
    setError('');
    void Promise.all([
      load('/api/workbench/library/skill-options?' + query),
      load('/api/workbench/model-connections?choices=1&' + query),
    ])
      .then(([page, connections]) => {
        if (!controller.signal.aborted) {
          setItems(page.items);
          setNext(page.nextOffset);
          setBindings(connections.items);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('无法载入工作区可选配置。');
      });
    return () => controller.abort();
  }, [workspaceId, offset]);
  const validModels = new Set(stageRoutes(definition).flatMap((stage) => [stage.model, stage.fallback]));
  return (
    <div className="space-y-4">
      <fieldset className="rounded-lg border p-3">
        <legend>随版本装载的技能（最多三个）</legend>
        {skills.map((pin) => (
          <div key={pin.id} className="flex items-center gap-2 text-sm">
            <span>
              {pin.id} · {pin.digest.slice(0, 12)}
            </span>
            <button
              type="button"
              className="text-primary underline"
              onClick={() => onChange({ ...definition, skills: skills.filter((v) => v.id !== pin.id) })}
            >
              移除
            </button>
          </div>
        ))}
        <select
          aria-label="添加已发布的技能版本"
          value=""
          className="mt-2 w-full rounded border bg-background p-2"
          disabled={skills.length >= 3}
          onChange={(e) => {
            const option = items[Number(e.target.value)];
            if (option)
              onChange({
                ...definition,
                skills: [
                  ...skills.filter((v) => v.id !== option.id),
                  { id: option.id, version: option.version, digest: option.digest },
                ],
              });
          }}
        >
          <option value="" disabled>
            选择已发布的技能版本
          </option>
          {items.map((item, i) => (
            <option key={item.id + '/' + item.version} value={i}>
              {item.label} · {item.digest.slice(0, 12)}
            </option>
          ))}
        </select>
        <div className="flex gap-3 text-primary">
          {offset > 0 && (
            <button type="button" onClick={() => setOffset(Math.max(0, offset - 20))}>
              上一页
            </button>
          )}
          {next !== null && (
            <button type="button" onClick={() => setOffset(next)}>
              下一页
            </button>
          )}
        </div>
      </fieldset>
      <fieldset className="space-y-2 rounded-lg border p-3">
        <legend>阶段模型凭据</legend>
        {pins
          .filter(
            (pin) =>
              !validModels.has(pin.model) ||
              !bindings.some((b) => b.id === pin.id && b.revision === pin.revision),
          )
          .map((pin) => (
            <button
              key={pin.id}
              type="button"
              className="block text-sm text-primary underline"
              onClick={() =>
                onChange({ ...definition, modelConnections: pins.filter((p) => p.id !== pin.id) })
              }
            >
              移除失效或未使用的连接 {pin.model} · r{pin.revision}
            </button>
          ))}
        {bindings
          .filter((b) => validModels.has(b.model))
          .map((b) => (
            <label className="block text-sm" key={b.id}>
              <input
                type="checkbox"
                checked={pins.some((p) => p.id === b.id && p.revision === b.revision)}
                onChange={(e) =>
                  onChange({
                    ...definition,
                    modelConnections: [
                      ...pins.filter((p) => p.model !== b.model),
                      ...(e.target.checked ? [{ id: b.id, revision: b.revision, model: b.model }] : []),
                    ],
                  })
                }
              />{' '}
              使用工作区连接 · {b.model} · r{b.revision}
            </label>
          ))}
        {canManageModels && <Link
          className="text-sm text-primary underline"
          href={'/workbench/model-connections?' + new URLSearchParams({ workspace_id: workspaceId })}
        >
          管理模型连接
        </Link>}
      </fieldset>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
