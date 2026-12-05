import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { biAgentSubmissionSchema } from './contracts';
import { forgetPending, pendingKey, readPending, rememberBiSubmission } from './pending-submission';

afterEach(() => vi.unstubAllGlobals());
it('recovers the same unconfirmed submission across reload without storing question or filters', async () => {
  const storage = new Map();
  vi.stubGlobal('window', { sessionStorage: {
    getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
  } });
  const input = biAgentSubmissionSchema.parse({ workspace_id: 'ws', dataset_id: 'demo', dataset_version: 1, model: 'deepseek-v4-flash',
    instruction: '选中的店铺卖了多少钱？', page_scope: { module: 'stores', store_ids: ['private-shop'] },
    conversation_id: randomUUID(), idempotency_key: randomUUID(), expected_conversation_version: 0 });
  await rememberBiSubmission(input);
  const key = pendingKey('ws', 'demo');
  expect(storage.get(key)).not.toContain('多少钱');
  expect(storage.get(key)).not.toContain('private-shop');
  const newIds = { conversation_id: randomUUID(), idempotency_key: randomUUID() };
  expect(await rememberBiSubmission({ ...input, ...newIds })).toEqual(input);
  expect(await rememberBiSubmission({ ...input, ...newIds, dataset_version: 2 })).toMatchObject(newIds);
  forgetPending(key, input.idempotency_key);
  expect(readPending(key)?.key).toBe(newIds.idempotency_key);
  forgetPending(key, newIds.idempotency_key);
  expect(readPending(key)).toBe(null);
});
