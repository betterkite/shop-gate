import { body, endpoint } from '@/lib/workbench/flows/http';
import { canvasRegistration, registerCanvas } from '@/lib/workbench/flows/jobs';

export function POST(request: Request) {
  return endpoint(request, 'run', async (actor) => {
    const { externalId } = canvasRegistration.parse(await body(request));
    return registerCanvas(actor, externalId);
  });
}
