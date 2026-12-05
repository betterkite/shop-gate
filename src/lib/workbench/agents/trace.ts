import type { PiAgentEvent, PiAgentTool } from '@/lib/agent/types';
import type { AgentStage } from './contracts';

export type AgentTrace = { stage: AgentStage; turn: number } & (
  | { kind: 'model'; name: string; attempt: number }
  | {
      kind: 'tool_started' | 'tool_completed' | 'tool_failed';
      name: string;
      operationId: string;
      durationMs: number | null;
    }
);

// Project only framework identities and timings. Tool data, arguments, reasoning and transport errors stay private.
export function toolTrace(
  stage: AgentStage,
  event: PiAgentEvent,
  tools: readonly PiAgentTool[],
): AgentTrace | undefined {
  if (event.type !== 'tool_started' && event.type !== 'tool_completed' && event.type !== 'tool_failed')
    return;
  return {
    kind: event.type,
    stage,
    turn: event.turn,
    operationId: event.operationId,
    name: tools.some((tool) => tool.name === event.toolCall.name) ? event.toolCall.name : 'unknown_tool',
    durationMs: event.type === 'tool_started' ? null : event.durationMs,
  };
}
