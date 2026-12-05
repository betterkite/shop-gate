export type NodeKind = 'agent' | 'connector' | 'review' | 'artifact';

interface NodeBase {
  id: string;
  name: string;
  dependsOn: string[];
}
export type FlowNode = NodeBase & (
  | { kind: 'agent'; agentId: string; version: number; instruction: string; role: string }
  | { kind: 'connector'; connectionId: string }
  | { kind: 'review'; instruction: string; assignee: string }
  | { kind: 'artifact' }
);
export interface FlowDraft { name: string; nodes: FlowNode[] }
export interface FlowSummary { id: string; name: string; revision: number; latestVersion: number }
export interface ReleaseSummary { version: number; name: string; publishedAt: string }
export interface ReleasedFlow extends ReleaseSummary, FlowDraft { publishedBy: string }
export interface FlowDetail extends FlowSummary, FlowDraft { versions: ReleaseSummary[] }

export type RunStatus = 'pending' | 'running' | 'waiting' | 'completed' | 'cancelled' | 'failed';
export type NodeStatus = RunStatus | 'skipped';
export interface NodeProgress {
  id: string;
  status: NodeStatus;
  output?: string;
}
export interface RunSummary {
  id: string;
  flowId: string;
  name: string;
  version: number;
  status: RunStatus;
  actorId: string;
  createdAt: string;
}
export interface RunDetail extends RunSummary {
  input: string;
  output: string | null;
  nodes: FlowNode[];
  progress: NodeProgress[];
  rerunOf: string | null;
  events: { nodeId: string | null; actorId: string; status: NodeStatus; detail: string; createdAt: string }[];
}
export interface FlowTrigger {
  workspaceId: string;
  actorId: string;
  flowId: string;
  version: number;
  input: string;
  idempotencyKey: string;
}

export const isTerminal = (status: RunStatus) => ['cancelled', 'completed', 'failed'].includes(status);
