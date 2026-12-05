import { z } from 'zod';
import type { SkillCandidate } from '@/lib/workbench/library/skill-loading/contracts';
import { identifier, versionNumber, type ReleaseOption } from '@/lib/workbench/agents/contracts';

export const budget = { cases: 8, checks: 4, instruction: 1200, context: 2800, expected: 250, activeRuns: 3, attempts: 3 } as const;
export const pageSize = 20;
const plain = (max: number) => z.string().max(max).refine(value => value.isWellFormed() && !value.includes('\0'));
const required = (max: number) => plain(max).refine(value => Boolean(value.trim()));
export const checkLabels = { equals: '完全一致', contains: '包含', excludes: '不含' } as const;
export const checkSchema = z.strictObject({ kind: z.enum(['equals', 'contains', 'excludes']), value: required(budget.expected) });
export const caseSchema = z.strictObject({
  title: required(80), instruction: required(budget.instruction), context: plain(budget.context),
  checks: z.array(checkSchema).min(1).max(budget.checks),
});
export const suiteSchema = z.strictObject({
  name: required(80), agentId: identifier, baselineVersion: versionNumber, cases: z.array(caseSchema).min(1).max(budget.cases),
});
export const runSchema = z.strictObject({
  revision: versionNumber, candidateVersion: versionNumber.nullable(), requestKey: z.uuid(), skillCandidateId: z.uuid().optional(),
});
export type SuiteDefinition = z.infer<typeof suiteSchema>;
export type Sample = z.infer<typeof caseSchema>;
export type ChatTurnChoice = { id: string; title: string; seq: number; question: string };
export type ImportedTurn = { sample: Sample; release: ReleaseOption; clipped: boolean };
export type EvaluationCall = {
  model: string;
  reportedModel?: string;
  stage: 'planning' | 'execution' | 'acceptance';
  turn: number;
  attempt: number;
  usageSource?: 'provider' | 'estimated' | 'cache_estimated' | 'mixed';
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
};
export type RunInput = z.infer<typeof runSchema>;
export type Suite = { id: string; revision: number; definition: SuiteDefinition };
export type SuiteSummary = { id: string; revision: number; name: string; caseCount: number };
export type Snapshot = { skillTrial?: SkillCandidate; scorer: 'literal-v1'; suite: SuiteDefinition; releases: ReleaseOption[]; maxModelTurns: number };
export type Run = { id: string; suiteId: string; revision: number; createdAt: Date; snapshot: Snapshot };
export type Cell = {
  calls?: EvaluationCall[];
  recordedTokens?: number | null;
  ordinal: number; state: 'queued' | 'running' | 'scored' | 'error'; output: string | null;
  checks: boolean[] | null; score: number | null; failure: string | null;
};
export type RunSummary = { id: string; revision: number; createdAt: Date; total: number; finished: number; errors: number; labels: string };
export type Report = Run & { cells: Cell[] };

export function scoreAnswer(checks: Sample['checks'], text: string) {
  const matches = checks.map(check => {
    if (check.kind === 'equals') return text === check.value;
    const present = text.includes(check.value);
    return check.kind === 'contains' ? present : !present;
  });
  return { checks: matches, score: Math.round(100 * matches.filter(Boolean).length / matches.length) };
}

// Return the differing span between the common prefix and suffix. Compare Unicode
// code points so an inserted emoji never leaves a broken surrogate in the report.
export function changedText(before: string, after: string) {
  if (before === after) return null;
  const left = [...before], right = [...after];
  let start = 0;
  while (start < left.length && start < right.length && left[start] === right[start]) start++;
  let leftEnd = left.length, rightEnd = right.length;
  while (leftEnd > start && rightEnd > start && left[leftEnd - 1] === right[rightEnd - 1]) {
    leftEnd--; rightEnd--;
  }
  return { before: left.slice(start, leftEnd).join(''), after: right.slice(start, rightEnd).join('') };
}

export function compareCells(baseline: Cell, candidate: Cell) {
  if (baseline.state !== 'scored' || candidate.state !== 'scored') return null;
  return {
    scoreDelta: candidate.score! - baseline.score!,
    textDifference: changedText(baseline.output!, candidate.output!),
    changedChecks: candidate.checks!.flatMap((pass, i) => pass === baseline.checks![i] ? [] : [i]),
  };
}
