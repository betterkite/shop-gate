import { imageId } from '@/lib/workbench/images/contracts';
import { imageRoute, json, type ImageParams } from '@/lib/workbench/images/http';
import { getPlan } from '@/lib/workbench/images/plans';

export function GET(request: Request, context: ImageParams) {
  return imageRoute(request, 'read', async (scope) =>
    json(await getPlan(scope, imageId.parse((await context.params).id))),
  );
}
