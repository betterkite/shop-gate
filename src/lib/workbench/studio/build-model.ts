import type { PiAgentModelProvider, PiAgentModelRequest, PiAgentTokenUsage } from '@/lib/agent/types';
import { limits } from '../agents/contracts';
import { WorkbenchProblem } from '../access';
import type { WorkbenchModel } from '../agents/catalog';
import { buildOutput, type BuildUsage } from './build-contract';
import { bundleSchema, type Bundle } from './contracts';

export function modelRequest(
  model: WorkbenchModel,
  instruction: string,
  base: Bundle,
  selected: string[],
): PiAgentModelRequest {
  return {
    model,
    maxTokens: limits.outputTokens,
    signal: AbortSignal.timeout(limits.timeoutMs),
    messages: [
      {
        role: 'system',
        content:
          '修改静态网页应用。只返回一个 JSON 对象，格式为 {"files":[{"path":"文件路径","content":"完整文件内容"}]}。返回所需的新文件或替换文件，未返回文件会保留。入口文件路径固定。仅使用本地应用文件。',
      },
      {
        role: 'user',
        content: JSON.stringify({
          instruction,
          entry: base.entry,
          files: base.files.filter((f) => selected.includes(f.path)),
        }),
      },
    ],
  };
}

function measured(u: PiAgentTokenUsage & { cacheWriteInputTokens?: number }): BuildUsage | null {
  if (u.usageSource === 'estimated' || u.usageSource === 'mixed') return null;
  const { inputTokens, outputTokens, totalTokens, cacheWriteInputTokens } = u;
  const cachedInputTokens = u.usageSource === 'cache_estimated' ? undefined : u.cachedInputTokens;
  if (
    ![inputTokens, outputTokens, totalTokens, cachedInputTokens ?? 0, cacheWriteInputTokens ?? 0].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    ) ||
    inputTokens + outputTokens !== totalTokens ||
    (cachedInputTokens ?? 0) + (cacheWriteInputTokens ?? 0) > inputTokens
  )
    throw new WorkbenchProblem(502, '模型用量回执不一致。');
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cachedInputTokens !== undefined && { cachedInputTokens }),
    ...(cacheWriteInputTokens !== undefined && { cacheWriteInputTokens }),
  };
}

export async function generateBundle(
  provider: PiAgentModelProvider,
  request: PiAgentModelRequest,
  base: Bundle,
  observe: (model: string | null, usage: BuildUsage | null, final?: boolean) => Promise<void>,
) {
  let text = '',
    ended = false,
    complete = false,
    reported: string | null = null,
    usage: BuildUsage | null = null;
  for await (const event of provider.complete(request)) {
    if (event.type === 'response_start') {
      if (
        !event.modelInferred &&
        /^[A-Za-z0-9_.:/-]{1,191}$/.test(event.model) &&
        !/^sk-/i.test(event.model)
      ) {
        reported = event.model;
        await observe(reported, usage);
      }
    } else if (event.type === 'usage') {
      const next = measured(event.usage);
      if (next && (!usage || next.totalTokens >= usage.totalTokens)) {
        usage = next;
        await observe(reported, usage);
      }
    } else if (event.type === 'finish') {
      complete = event.reason === 'stop';
      ended = true;
    } else if (event.type === 'text_delta') {
      text += event.delta;
      if (text.length > limits.output) throw new WorkbenchProblem(422, '模型返回的文件超过大小限制。');
    }
  }
  if (!ended) throw new WorkbenchProblem(502, '模型连接中断，未收到完成回执。');
  await observe(reported, usage, true);
  if (!complete) throw new WorkbenchProblem(422, '模型未返回完整文件，可能已达到输出限制。');
  try {
    const updates = buildOutput.parse(JSON.parse(text.trim()));
    const merged = new Map(base.files.map((f) => [f.path, f]));
    const paths = new Set<string>();
    for (const file of updates.files) {
      if (paths.has(file.path.toLowerCase())) throw new Error('Duplicate output path');
      paths.add(file.path.toLowerCase());
      merged.set(file.path, file);
    }
    return bundleSchema.parse({ entry: base.entry, files: [...merged.values()] });
  } catch {
    throw new WorkbenchProblem(422, '模型返回的文件格式、路径或大小不符合工坊要求。');
  }
}
