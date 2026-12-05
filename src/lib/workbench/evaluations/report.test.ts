import { describe, expect, it, vi } from 'vitest';
import { callReceipts } from './report';

vi.mock('@/lib/db/client', () => ({ prisma: {} }));

describe('evaluation call receipts', () => {
  const attempt = {
    model: 'stable-profile',
    stage: 'execution',
    attempt: 1,
    turn: 1,
    inputTokens: 8,
    outputTokens: 2,
  };

  it('projects only model and metering fields, distinguishing explicit zero, estimate and missing telemetry', () => {
    const rows = callReceipts([
      { ...attempt, usageReported: false, cachedInputTokens: 0 },
      {
        ...attempt,
        attempt: 2,
        usageReported: true,
        reportedModel: 'vendor-revision',
        cachedInputTokens: 0,
        prompt: 'private',
        publicSnapshot: { connectionId: 'private-id' },
      },
      { ...attempt, usageReported: true, usageSource: 'estimated' },
    ]);
    expect(rows[0]).not.toHaveProperty('inputTokens');
    expect(rows[0]).not.toHaveProperty('usageSource');
    expect(rows[1]).toMatchObject({
      model: 'stable-profile',
      reportedModel: 'vendor-revision',
      inputTokens: 8,
      outputTokens: 2,
      cachedInputTokens: 0,
      usageSource: 'provider',
    });
    expect(rows[1]).not.toHaveProperty('prompt');
    expect(rows[1]).not.toHaveProperty('publicSnapshot');
    expect(rows[2]).toMatchObject({ usageSource: 'estimated' });
    expect(rows[2].cachedInputTokens).toBeUndefined();
    expect(callReceipts(null)).toEqual([]);
  });
});
