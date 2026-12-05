import { PiAgentContextManager } from '@/lib/agent/context/context-manager';
import type { WorkspaceDefaults } from './contracts';

// Compaction uses PI's deterministic summaries. The cumulative run budget and output limit still apply.
export function workspaceContextManager(
  policy: WorkspaceDefaults['compression'] | undefined,
  inputLimit: number,
  maxOutput: number,
) {
  if (!policy || policy === 'off') return undefined;
  const maxInputTokens = Math.min(inputLimit, policy === 'early' ? 8192 : 16384);
  return new PiAgentContextManager({
    contextWindowTokens: maxInputTokens + maxOutput,
    maxInputTokens,
    reservedOutputTokens: maxOutput,
  });
}
