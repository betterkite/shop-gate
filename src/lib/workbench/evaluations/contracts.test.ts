import { describe, expect, it } from 'vitest';
import { budget, changedText, scoreAnswer, suiteSchema } from './contracts';

describe('literal evaluation checks', () => {
  it('compares literal text, including whitespace, Unicode, and punctuation, with no regular expression execution', () => {
    expect(scoreAnswer([{ kind: 'equals', value: 'A\n甲' }, { kind: 'contains', value: 'a' },
      { kind: 'excludes', value: '.*' }], 'A\n甲')).toEqual({ checks: [true, false, true], score: 67 });
    expect(scoreAnswer([{ kind: 'equals', value: 'A ' }], 'A')).toEqual({ checks: [false], score: 0 });
  });
  it('retains whole Unicode code points in inserted, replaced and deleted difference spans', () => {
    expect(changedText('仓库📦余量', '仓库📈余量')).toEqual({ before: '📦', after: '📈' });
    expect(changedText('补货', '请补货')).toEqual({ before: '', after: '请' });
    expect(changedText('请补货', '补货')).toEqual({ before: '请', after: '' });
    expect(changedText('相同', '相同')).toBeNull();
  });
  it('enforces sample, expectation and text budgets and rejects executable rules', () => {
    const sample = { title: '一', context: '', instruction: '核对', checks: [{ kind: 'contains', value: '甲' }] };
    const suite = { name: '校验', agentId: 'test', baselineVersion: 1, cases: [sample] };
    expect(suiteSchema.safeParse(suite).success).toBe(true);
    for (const patch of [{ cases: [] }, { cases: Array(budget.cases + 1).fill(sample) },
      { cases: [{ ...sample, checks: [] }] }, { cases: [{ ...sample, checks: Array(budget.checks + 1).fill(sample.checks[0]) }] },
      { cases: [{ ...sample, checks: [{ kind: 'script', value: 'abc' }] }] },
      { cases: [{ ...sample, context: '甲'.repeat(budget.context + 1) }] }]) {
      expect(suiteSchema.safeParse({ ...suite, ...patch }).success).toBe(false);
    }
  });
});
