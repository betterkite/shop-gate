import { z } from 'zod';
import { body, reply, scoped } from '../request';
import { decideReview, ruleInput, saveRule } from '@/lib/workbench/connections/business-rules';
import { requireBusinessManager } from '@/lib/workbench/connections/business-management';
const cmd = z.discriminatedUnion('action', [
  ruleInput.extend({ action: z.literal('save') }),
  z.strictObject({ action: z.literal('approve'), id: z.uuid(), input: z.string().trim().min(1).max(4096) }),
  z.strictObject({ action: z.literal('reject'), id: z.uuid() }),
]);
export function POST(req: Request) {
  return reply(async () => {
    const s = await scoped(req, 'edit');
    await requireBusinessManager(s);
    const data = await body(req, cmd);
    if (data.action === 'save') {
      const { action, ...rule } = data;
      return saveRule(s, rule);
    }
    return decideReview(s, data.id, data.action, data.action === 'approve' ? data.input : undefined);
  });
}
