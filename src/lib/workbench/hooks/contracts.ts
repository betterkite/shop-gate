import { z } from 'zod';

import { positiveVersion, ref } from '@/lib/workbench/flows/design';

const release = { flowId: ref, version: positiveVersion, event: z.enum(['completed', 'failed', 'waiting']) };
export const registration = z.discriminatedUnion('action', [
  z.strictObject({ ...release, action: z.literal('todo'), assigneeId: ref }),
  z.strictObject({
    ...release,
    action: z.literal('notify'),
    connectionId: ref,
    confirmDelivery: z.literal(true),
  }),
]);
export const toggle = z.strictObject({ enabled: z.boolean(), confirmDelivery: z.literal(true).optional() });
export type Registration = z.infer<typeof registration>;
export const eventLabels = {
  completed: '流程已完成',
  failed: '流程执行失败',
  waiting: '步骤需要审核',
} as const;
export const stateLabels = {
  queued: '排队中',
  todo: '待处理',
  handled: '已处理',
  sending: '正在投递',
  sent: '已投递',
  skipped: '已跳过',
  failed: '投递失败',
  unknown: '送达待核实',
} as const;

export type Scope = { workspaceId: string; actorId: string };
export type Hook = {
  id: string;
  workspace_id: string;
  actor_id: string;
  flow_id: string;
  version: number;
  event_kind: keyof typeof eventLabels;
  assignee_id: string | null;
  connection_id: string | null;
  catalog_id: string | null;
  connection_revision: string | null;
  enabled: boolean;
};
export type History = {
  id: string;
  hook_id: string;
  source_event: string;
  state: keyof typeof stateLabels;
  reason: string;
  receipt: string | null;
  run_id: string;
  node_id: string;
  name: string;
  version: number;
  event_kind: Hook['event_kind'];
  occurred_at: Date;
  source_detail: string | null;
  updated_at: Date;
  assignee_id: string | null;
  destination: string;
};
