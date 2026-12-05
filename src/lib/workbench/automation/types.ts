import type { Schedule } from './schedule';

export type AutomationScope = { workspaceId: string; actorId: string };
export type PlanInput = {
  name: string; flow_id: string; version: number; input: string;
  connection_id: string | null; schedule: Schedule;
};
export type Plan = PlanInput & {
  id: string; workspace_id: string; actor_id: string;
  next_at: Date | null; created_at: Date;
};
export type FlowStatus = 'pending' | 'running' | 'waiting' | 'completed' | 'cancelled' | 'failed';
export type RunStatus = 'queued' | 'tracking' | 'ready' | 'sending' | 'completed'
  | 'failed' | 'interrupted' | 'cancelled' | 'delivery_failed' | 'delivery_unknown' | 'skipped';
export type RunEvent = { at: string; message: string };
export type Run = {
  id: string; workspace_id: string; plan_id: string; trigger: 'manual' | 'schedule';
  scheduled_at: Date; created_at: Date; status: RunStatus; flow_attempt: number;
  flow_run_id: string | null; flow_status: FlowStatus | null; output: string | null;
  receipt: { id: string } | null; events: RunEvent[];
};
export type FlowChoice = { flow_id: string; version: number; name: string };
export type ConnectionChoice = { id: string; name: string };
export class AutomationProblem extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
