import { WorkbenchProblem } from '@/lib/workbench/access';
import { maxReferenceBytes } from '@/lib/workbench/images/contracts';
import { normalizeRaster, readLimited, withUploadSlot } from '@/lib/workbench/images/bytes';
import { listReferences, saveReference } from '@/lib/workbench/images/assets';
import { imageRoute, json } from '@/lib/workbench/images/http';

export function GET(request: Request) {
  return imageRoute(request, 'read', async (scope) => json({ references: await listReferences(scope) }));
}
export function POST(request: Request) {
  return imageRoute(request, 'edit', (scope) =>
    withUploadSlot(async () => {
      if (Number(request.headers.get('content-length')) > maxReferenceBytes)
        throw new WorkbenchProblem(413, '单张参考图最大为 16 MiB。');
      const bytes = await readLimited(request.body, maxReferenceBytes);
      const image = await normalizeRaster(bytes, request.headers.get('content-type') ?? '');
      return json(await saveReference(scope, image), 201);
    }),
  );
}
