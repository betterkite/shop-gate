import { z } from 'zod';
import type { FlowDraft, FlowNode } from './types';

export class FlowError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}
export const positiveVersion = z.number().int().min(1).max(2147483647);
export const validText = (value: string) => value.isWellFormed() && !value.includes('\0');
export const ref = z.string().trim().min(1).max(200).refine(validText);
export const triggerSchema = z.object({
  workspaceId: ref, actorId: ref, flowId: ref, version: positiveVersion,
  input: z.string().max(32000).refine(validText), idempotencyKey: ref,
});
const nodeId = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/);
const base = { id: nodeId, name: z.string().trim().min(1).max(100).refine(validText), dependsOn: z.array(nodeId).max(32) };
const draftRef = z.string().trim().max(200).refine(validText);
const instruction = z.string().trim().max(4000).refine(validText);
export const draftSchema = z.object({
  name: z.string().trim().min(1).max(100).refine(validText),
  nodes: z.array(z.discriminatedUnion('kind', [
    z.object({ ...base, kind: z.literal('agent'), agentId: draftRef, version: positiveVersion, role: draftRef.default(''), instruction }),
    z.object({ ...base, kind: z.literal('connector'), connectionId: draftRef }),
    z.object({ ...base, kind: z.literal('review'), assignee: draftRef.default(''), instruction }),
    z.object({ ...base, kind: z.literal('artifact') }),
  ])).max(32),
});
export function parse<T>(schema: z.ZodType<T>, value: unknown, message = '请求内容格式有误'): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new FlowError(message);
  return parsed.data;
}

// Canonical topological order also resolves ties between simultaneously ready nodes.
export function publishedNodes(draft: FlowDraft): FlowNode[] {
  const nodes = [...draft.nodes].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const ids = new Set(nodes.map(n => n.id));
  if (ids.size !== nodes.length) throw new FlowError('节点标识必须唯一');
  const referenced = new Set<string>();
  for (const node of nodes) {
    if (new Set(node.dependsOn).size !== node.dependsOn.length) throw new FlowError(node.name + ' 重复引用了依赖');
    for (const id of [...node.dependsOn].sort()) {
      if (!ids.has(id)) throw new FlowError(node.name + ' 引用了不存在的节点 ' + id);
      referenced.add(id);
    }
    if (node.kind === 'agent' && !(node.agentId && node.instruction)) throw new FlowError(node.name + ' 缺少智能体或执行指令');
    if (node.kind === 'connector' && !node.connectionId) throw new FlowError(node.name + ' 缺少连接标识');
    if (node.kind === 'review' && !node.instruction) throw new FlowError(node.name + ' 缺少审核要求');
  }
  const done = new Set<string>();
  const ordered: FlowNode[] = [];
  while (ordered.length < nodes.length) {
    const next = nodes.find(n => !done.has(n.id) && n.dependsOn.every(id => done.has(id)));
    if (!next) throw new FlowError('流程包含循环依赖，请检查 ' + nodes.filter(n => !done.has(n.id)).map(n => n.name).join('、'));
    done.add(next.id);
    ordered.push({ ...next, dependsOn: [...next.dependsOn].sort() });
  }
  const ends = nodes.filter(n => !referenced.has(n.id));
  if (ends.length !== 1 || ends[0].kind !== 'artifact' || nodes.filter(n => n.kind === 'artifact').length !== 1) {
    throw new FlowError('流程需要一个最终成果节点，所有分支都必须汇入该节点');
  }
  return ordered;
}
