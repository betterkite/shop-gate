'use client';

import {
  minOutputTokens,
  modelName,
  supportsReasoning,
  type ModelOption,
  type WorkbenchModel,
} from '@/lib/workbench/agents/catalog';
import { limits, stageLabels, type AgentDefinition, type AgentStage } from '@/lib/workbench/agents/contracts';
import { stageRoutes, tokenBudget } from '@/lib/workbench/agents/stages';
import { compression, compressionLabels } from '@/lib/workbench/model-defaults/contracts';
import { field } from './client';

type RouteSettings = {
  model: WorkbenchModel;
  fallback?: WorkbenchModel;
  retries?: number;
  temperature?: number;
  reasoningEffort?: 'low' | 'medium' | 'high';
  maxOutputTokens?: number;
};
const stages = ['planning', 'execution', 'acceptance'] as const;

export function ModelSettings({
  definition,
  onChange,
  models,
}: {
  definition: AgentDefinition;
  models: ModelOption[];
  onChange: (value: AgentDefinition) => void;
}) {
  const routes = stageRoutes(definition);
  const budget = tokenBudget(definition);
  const minBudget = routes.reduce((sum, route) => sum + minOutputTokens(route.model, route.fallback), 0);
  const options = [...models];
  for (const route of routes)
    for (const id of [route.model, route.fallback]) {
      if (id && !options.some((option) => option.id === id))
        options.push({ id, name: modelName(id) + '（部署未启用）' });
    }

  function update(stage: AgentStage, next?: RouteSettings) {
    const configured = { ...definition.stages };
    let model = definition.model;
    const canReason =
      next && supportsReasoning(next.model) && (!next.fallback || supportsReasoning(next.fallback));
    const settings = next && {
      reasoningEffort: canReason ? next.reasoningEffort : undefined,
      retries: next.retries,
      fallback: next.fallback,
      temperature: next.temperature,
      maxOutputTokens: next.maxOutputTokens,
    };
    if (stage === 'execution' && next) {
      model = next.model;
      configured.execution = settings;
    } else if (stage !== 'execution') {
      if (next) configured[stage] = { ...settings, model: next.model };
      else delete configured[stage];
    }
    const minTurns = 1 + Number(Boolean(configured.planning)) + Number(Boolean(configured.acceptance));
    const nextDefinition = { ...definition, stages: configured, model, maxTurns: Math.max(minTurns, definition.maxTurns) };
    const used = new Set(stageRoutes(nextDefinition).flatMap((route) => [route.model, route.fallback]));
    if (nextDefinition.modelConnections)
      nextDefinition.modelConnections = nextDefinition.modelConnections.filter((pin) => used.has(pin.model));
    onChange(nextDefinition);
  }

  return (
    <fieldset className="space-y-3">
      <legend className="mb-1 font-semibold">阶段与模型</legend>
      <p className="text-xs font-normal text-muted-foreground">
        规划产生参考步骤，执行可调用已授权工具，验收核对候选答复并输出最终结果。每个已启用阶段至少占一轮。
      </p>
      <label className="block">
        上下文压缩策略
        <select className={field} value={definition.compression ?? 'off'}
          onChange={(e) => onChange({ ...definition, compression: compression.parse(e.target.value) })}>
          {compression.options.map((key) => <option key={key} value={key}>{compressionLabels[key]}</option>)}
        </select>
      </label>
      {stages.map((stage) => {
        const route = routes.find((item) => item.stage === stage);
        return (
          <fieldset key={stage} className="rounded-lg border p-3">
            <legend className="px-1">
              {stage === 'execution' ? (
                '执行'
              ) : (
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={Boolean(route)}
                    onChange={(e) =>
                      update(stage, e.target.checked ? { model: definition.model } : undefined)
                    }
                  />
                  {stageLabels[stage]}
                </label>
              )}
            </legend>
            {route && (
              <div className="grid gap-3 md:grid-cols-[2fr_2fr_1fr]">
                <label>
                  主模型
                  <select
                    className={field}
                    value={route.model}
                    onChange={(e) => {
                      const model = e.target.value as WorkbenchModel;
                      update(stage, {
                        ...route,
                        model,
                        fallback: route.fallback === model ? undefined : route.fallback,
                      });
                    }}
                  >
                    {options.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  备用模型
                  <select
                    className={field}
                    value={route.fallback ?? ''}
                    onChange={(e) =>
                      update(stage, {
                        ...route,
                        fallback: (e.target.value || undefined) as WorkbenchModel | undefined,
                      })
                    }
                  >
                    <option value="">无</option>
                    {options
                      .filter((m) => m.id !== route.model)
                      .map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name}
                        </option>
                      ))}
                  </select>
                </label>
                <label>
                  主模型重试
                  <select
                    className={field}
                    value={route.retries}
                    onChange={(e) => update(stage, { ...route, retries: Number(e.target.value) })}
                  >
                    {[0, 1, 2].map((n) => (
                      <option key={n} value={n}>
                        {n} 次
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  温度（可选）
                  <input
                    type="number"
                    min={0}
                    max={1}
                    step="any"
                    placeholder="使用模型默认值"
                    className={field}
                    disabled={!!route.reasoningEffort}
                    value={route.temperature ?? ''}
                    onChange={(e) =>
                      update(stage, {
                        ...route,
                        temperature: e.target.value === '' ? undefined : Number(e.target.value),
                      })
                    }
                  />
                </label>
                {supportsReasoning(route.model) && (!route.fallback || supportsReasoning(route.fallback)) && (
                  <label>
                    思考强度
                    <select
                      className={field}
                      value={route.reasoningEffort ?? ''}
                      onChange={(e) => {
                        const effort = (e.target.value || undefined) as RouteSettings['reasoningEffort'];
                        update(stage, {
                          ...route,
                          reasoningEffort: effort,
                          temperature: effort ? undefined : route.temperature,
                        });
                      }}
                    >
                      <option value="">模型默认</option>
                      <option value="low">低</option>
                      <option value="medium">中</option>
                      <option value="high">高</option>
                    </select>
                    <span className="text-xs font-normal text-muted-foreground">
                      显式强度须所选模型支持。Anthropic 使用自适应思考。
                    </span>
                  </label>
                )}
                <label>
                  阶段输出 Token 上限
                  <input
                    type="number"
                    min={minOutputTokens(route.model, route.fallback)}
                    max={limits.outputTokens}
                    placeholder="按剩余预算分配"
                    className={field}
                    value={route.maxOutputTokens ?? ''}
                    onChange={(e) =>
                      update(stage, {
                        ...route,
                        maxOutputTokens: e.target.value === '' ? undefined : Number(e.target.value),
                      })
                    }
                  />
                </label>
              </div>
            )}
          </fieldset>
        );
      })}
      <p className="text-xs font-normal text-muted-foreground">
        收到响应前的临时故障可重试；主模型仍不可用时尝试备用模型。已有工具调用历史的阶段沿用同一模型。
      </p>
      <div className="grid gap-3 sm:grid-cols-3">
        <label>
          总轮数上限
          <select
            className={field}
            value={definition.maxTurns}
            onChange={(e) => onChange({ ...definition, maxTurns: Number(e.target.value) })}
          >
            {[1, 2, 3, 4]
              .filter((n) => n >= routes.length)
              .map((n) => (
                <option key={n} value={n}>
                  {n} 轮
                </option>
              ))}
          </select>
        </label>
        <label>
          单轮应用计价上限（人民币分）
          <input className={field} type="number" min={0} max={1_000_000_000} step={1}
            placeholder="不设限" value={definition.budget?.maxCostCents ?? ''}
            onChange={e => onChange({ ...definition, budget: { ...budget,
              maxCostCents: e.target.value === '' ? undefined : Number(e.target.value) } })} />
          <small>留空不设限。启用后仅运行可报价的文本调用和限额生图网关。费用未确认时保留预留。</small>
        </label>
        <label>
          总输入 Token 上限
          <input
            className={field}
            type="number"
            required
            min={1}
            max={limits.inputTokens}
            value={budget.inputTokens}
            onChange={(e) =>
              onChange({ ...definition, budget: { ...budget, inputTokens: Number(e.target.value) } })
            }
          />
        </label>
        <label>
          总输出 Token 上限
          <input
            className={field}
            type="number"
            required
            min={minBudget}
            max={limits.outputTokens}
            value={budget.outputTokens}
            onChange={(e) =>
              onChange({ ...definition, budget: { ...budget, outputTokens: Number(e.target.value) } })
            }
          />
        </label>
      </div>
    </fieldset>
  );
}
