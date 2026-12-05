import { z } from 'zod';
import type { PiAgentTool } from '@/lib/agent/types';
import { recheckWorkbenchActor, WorkbenchProblem } from '../access';
import { windowInput } from './contracts';
import { compareTraffic } from './compare';
import { availableStores, marketplaceReport } from './store';

const toolInput = z.union([
  z.strictObject({ list: z.literal(true) }),
  windowInput.extend({ compare: z.literal('traffic_change') }).strict(),
  windowInput,
]);
export function makeMarketplaceTool(workspaceId: string, actorId: string): PiAgentTool {
  return {
    name: 'marketplace_report',
    description:
      '读取空间内 Temu 店铺的完整日报。先列出店铺与站点，再查看 7、14 或 30 天的流量、订单、商品排行、缺报日期及来源；要找曝光上升但点击率下降的商品，请指定 compare=traffic_change，一次对比全店商品的两个相邻完整周期。',
    effect: 'read',
    idempotency: 'intrinsic',
    inputSchema: {
      type: 'object',
      properties: {
        compare: { type: 'string', enum: ['traffic_change'] },
        list: { type: 'boolean' },
        store: { type: 'string' },
        site: { type: 'string' },
        days: { type: 'integer', enum: [7, 14, 30] },
        end: { type: 'string' },
        page: { type: 'integer', minimum: 1 },
      },
      additionalProperties: false,
    },
    parseInput: (v) => toolInput.parse(v),
    execute: async (v) => {
      const input = toolInput.parse(v);
      try {
        await recheckWorkbenchActor(workspaceId, actorId, 'read');
        if ('list' in input) return { ok: true, data: { stores: await availableStores(workspaceId) } };
        if ('compare' in input) return { ok: true, data: await compareTraffic(workspaceId, input) };
        return { ok: true, data: await marketplaceReport(workspaceId, input) };
      } catch (error) {
        return {
          ok: false,
          error: {
            code: 'REPORT_UNAVAILABLE',
            message: error instanceof WorkbenchProblem ? error.message : '日报暂时无法读取。',
          },
        };
      }
    },
  };
}
