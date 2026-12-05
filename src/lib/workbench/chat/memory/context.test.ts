import { expect, it } from 'vitest';
import { limits } from '@/lib/workbench/agents/contracts';
import { edit } from './contracts';
import { withPreferences } from './context';

it('preserves conversation roles and intent while adding bounded preference data', () => {
  const base = { messages: [{ role: 'user', content: '本月情况？' }], intent: { goal: '汇总' } };
  const value = '日期、来源和订单数；保留 "引号"';
  const result = JSON.parse(
    withPreferences(JSON.stringify(base), [{ key: 'analysis.evidence_style', value }]),
  );
  expect(result).toEqual({ ...base, personalPreferences: [{ key: 'analysis.evidence_style', value }] });
  expect(withPreferences(JSON.stringify(base), [])).toBe(JSON.stringify(base));
  const full = JSON.stringify({ messages: ['x'.repeat(limits.context - 18)] });
  expect(withPreferences(full, [{ key: 'output.detail_level', value: '简短' }])).toBe(full);
});
it('rejects untrusted scope selection, executable control keys and malformed values', () => {
  const base = {
    action: 'remember',
    id: 'f6a84d4e-9495-4f86-9909-6a683b1a94c3',
    turn: null,
    key: 'output.detail_level',
    value: '简短',
  };
  expect(edit.safeParse(base).success).toBe(true);
  for (const extra of [
    { actorId: 'other' },
    { agentId: 'other' },
    { workspace_id: 'other' },
    { key: 'authorization.role' },
    { value: 'x\0y' },
    { value: 'x'.repeat(513) },
  ])
    expect(edit.safeParse({ ...base, ...extra }).success).toBe(false);
});
