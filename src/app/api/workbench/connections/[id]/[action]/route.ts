import { z } from 'zod';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { deliverConnection, discoverConnection, readConnection } from '@/lib/workbench/connections/runtime';
import { body, reply, scoped } from '../../request';

const operation_id = z.string().min(1).max(256);
export function POST(request: Request, context: { params: Promise<{ id: string; action: string }> }) {
  return reply(async () => {
    const { id: connectionId, action } = await context.params;
    if (!['read', 'deliver', 'discover'].includes(action)) throw new WorkbenchProblem(404, '连接操作不存在。');
    const access = await scoped(request, action === 'deliver' ? 'deliver' : 'run');
    const scope = { ...access, connectionId, signal: request.signal };
    if (action === 'deliver') {
      const data = await body(request, z.strictObject({ operation_id, text: z.string() }));
      return deliverConnection({ ...scope, operationId: data.operation_id, text: data.text });
    }
    if (action === 'read') {
      const data = await body(request, z.strictObject({ operation_id, input: z.string() }));
      return readConnection({ ...scope, operationId: data.operation_id, input: data.input });
    }
    const data = await body(request, z.strictObject({ operation_id }));
    return discoverConnection({ ...scope, operationId: data.operation_id });
  });
}
