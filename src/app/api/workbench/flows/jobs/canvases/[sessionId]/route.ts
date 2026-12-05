import { z } from 'zod';
import { FlowError, positiveVersion } from '@/lib/workbench/flows/design';
import { endpoint } from '@/lib/workbench/flows/http';
import { readCanvas } from '@/lib/workbench/flows/jobs';

const versionNumber = z
  .string()
  .regex(/^[1-9]\d{0,9}$/)
  .transform(Number)
  .pipe(positiveVersion);

export function GET(request: Request, context: { params: Promise<{ sessionId: string }> }) {
  return endpoint(request, 'read', async (actor) => {
    const versions = new URL(request.url).searchParams.getAll('version');
    if (versions.length > 1) throw new FlowError('请指定一个画布版本');
    const version = versions.length ? versionNumber.parse(versions[0]) : undefined;
    return readCanvas(actor, z.uuid().parse((await context.params).sessionId), version);
  });
}
