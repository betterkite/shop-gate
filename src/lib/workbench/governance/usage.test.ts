import { expect, it, vi } from 'vitest';
import { overallCacheUsage } from './usage';

vi.mock('@/lib/db/client', () => ({ prisma: {} }));

it('weights cache coverage by disclosed input tokens across model and stage groups', () => {
  expect(overallCacheUsage([
    { cached: 3, cacheInputs: 4, cacheKnown: 1 },
    { cached: 0, cacheInputs: 96, cacheKnown: 2 },
    { cached: 0, cacheInputs: 0, cacheKnown: 0 },
  ])).toEqual({ hits: 3, knownInput: 100, knownCalls: 3, percent: 3 });
  expect(overallCacheUsage([{ cached: 0, cacheInputs: 8, cacheKnown: 1 }]).percent).toBe(0);
  expect(overallCacheUsage([{ cached: 0, cacheInputs: 0, cacheKnown: 1 }]).percent).toBeNull();
  expect(overallCacheUsage([]).percent).toBeNull();
});
