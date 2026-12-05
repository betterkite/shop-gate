import { z } from 'zod';
import type { PiAgentTool } from '@/lib/agent/types';
import { WorkbenchProblem, recheckWorkbenchActor } from '../access';
import { agentReadBindings } from './store';
import { readConnection } from './runtime';

const read = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('read'), id: z.uuid(), input: z.string().trim().min(1).max(4096) }),
]);
export function makeBoundReadTool(workspaceId: string, actorId: string, granted: string[]): PiAgentTool {
  return {
    name: 'read_authorized_source',
    description:
      '列出当前助手已授权的经营数据工具，再按指定工具的参数说明读取数据。结构化参数使用 JSON 文本。引用数据时保留返回的来源和读取编号。',
    effect: 'read',
    idempotency: 'operation_key',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'read'] },
        id: { type: 'string' },
        input: { type: 'string' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    parseInput: (v) => read.parse(v),
    execute: async (v, ctx) => {
      const cmd = read.parse(v);
      try {
        await recheckWorkbenchActor(workspaceId, actorId, 'run');
        const choices = (await agentReadBindings(workspaceId)).filter((c) => granted.includes(c.id));
        if (cmd.action === 'list') return { ok: true, data: { sources: choices } };
        const selected = choices.find((c) => c.id === cmd.id);
        if (!selected) throw new WorkbenchProblem(403, '此助手未获准使用该数据源。');
        const result = await readConnection({
          workspaceId,
          actorId,
          connectionId: selected.id,
          operationId: ctx.operationId,
          input: cmd.input,
          signal: ctx.signal,
        });
        return {
          ok: true,
          data: {
            source: selected.name,
            method: selected.method,
            operationId: ctx.operationId,
            text: result.text,
          },
        };
      } catch (e) {
        return {
          ok: false,
          error: {
            code: 'SOURCE_UNAVAILABLE',
            message: e instanceof WorkbenchProblem ? e.message : '当前无法取得数据。',
          },
        };
      }
    },
  };
}
