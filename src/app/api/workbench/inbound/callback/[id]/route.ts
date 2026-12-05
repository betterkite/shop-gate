import { workbenchError } from '@/lib/workbench/access';
import { receiveInboundCallback } from '@/lib/workbench/inbound/receive';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

async function callback(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    return await receiveInboundCallback(req, (await params).id);
  } catch (error) {
    return workbenchError(error);
  }
}

export { callback as POST, callback as GET };
