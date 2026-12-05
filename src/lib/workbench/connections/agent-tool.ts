import { defaultForOperation } from '../environments/instances';
import { z } from 'zod';
import type { PiAgentTool } from '@/lib/agent/types';
import { WorkbenchProblem, recheckWorkbenchActor } from '../access';
import { agentReadBindings } from './store';
import { assertDispatchGrant, beginBusinessRead, finishBusinessRead, permittedIds } from './business-rules';
import { ConnectionError } from './catalog';
import { readConnection } from './runtime';

const read = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('read_default'), input: z.string().trim().min(1).max(4096) }),
  z.strictObject({ action: z.literal('read'), id: z.uuid(), input: z.string().trim().min(1).max(4096) }),
]);
export function makeBoundReadTool(workspaceId: string, actorId: string, granted: string[], agentId:string, version:number): PiAgentTool {
  const identity={workspaceId,actorId,agentId,version};
  return {
    name: 'read_authorized_source',
    description:
      '列出当前助手已授权的经营数据工具，再按指定工具的参数说明读取数据。使用 read_default 在本助手已获准的空间默认环境执行只读查询。结构化参数使用 JSON 文本。引用数据时保留返回的来源和读取编号。',
    effect: 'read',
    idempotency: 'operation_key',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'read', 'read_default'] },
        id: { type: 'string' },
        input: { type: 'string' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    parseInput: (v) => read.parse(v),
    execute: async (v, ctx) => {
      const selection = read.parse(v);
      try {
        await recheckWorkbenchActor(workspaceId, actorId, 'run');
        const cmd=selection.action==='read_default' ? { action:'read' as const,
          id:await defaultForOperation({workspaceId,actorId},ctx.operationId), input:selection.input } : selection;
        const choices = (await agentReadBindings(workspaceId)).filter((c) => granted.includes(c.id));
        if (cmd.action === 'list') {
          const live=await permittedIds(identity);
          return {ok:true,data:{sources:choices.filter(c=>live.includes(c.id))}};
        }
        const selected = choices.find((c) => c.id === cmd.id);
        if (!selected) throw new WorkbenchProblem(403, '此助手未获准使用该数据源。');
        const call=await beginBusinessRead(identity,selected.id,ctx.operationId,cmd.input);
        if(call.mode!=='read' && call.mode!=='replay'){
          const codes={deny:'BUSINESS_RULE_DENIED',review:'BUSINESS_REVIEW_REQUIRED',busy:'BUSINESS_READ_PENDING',closed:'BUSINESS_REQUEST_CLOSED'};
          const messages={deny:'空间规则未授权此次读取。',review:'请空间负责人复核本次查询，再使用相同参数读取。',busy:'相同读取正在执行。',closed:'此读取回执已关闭。'};
          return {ok:false,error:{code:codes[call.mode],message:messages[call.mode]+' 回执 '+call.id+(call.reviewId?'，复核编号 '+call.reviewId:'')}};
        }
        let text:string;
        try {
          text=call.mode==='replay'?call.cachedText!:(await readConnection({
            workspaceId,actorId,connectionId:selected.id,operationId:ctx.operationId,input:cmd.input,signal:ctx.signal,
            checkReadGrant:tx=>assertDispatchGrant(tx,identity,selected.id,call),
          })).text;
        } catch(e) {
          const external=e instanceof ConnectionError && ['READ_FAILED','METHOD_UNAVAILABLE'].includes(e.code);
          await finishBusinessRead(identity,selected.id,call,external?'external_failed':'failed');
          if(!(e instanceof WorkbenchProblem))throw e;
          return {ok:false,error:{code:external?'BUSINESS_EXTERNAL_FAILED':'BUSINESS_READ_FAILED',message:e.message+' 回执 '+call.id}};
        }
        const status=await finishBusinessRead(identity,selected.id,call,'read');
        if(status==='withheld') return {ok:false,error:{code:'BUSINESS_RULE_REVOKED',message:'读取期间权限已变化，结果已扣留。回执 '+call.id}};
        return {
          ok: true,
          data: {
            source: selected.name,
            method: selected.method,
            operationId: ctx.operationId,
            receiptId:call.id,
            ...(status==='receipt'?{result:'调用成功，按规则仅返回回执。'}:{text}),
          },
        };
      } catch (e) {
        if (!(e instanceof WorkbenchProblem)) throw e;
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
