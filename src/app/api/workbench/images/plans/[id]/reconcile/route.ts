import { z } from 'zod';
import { imageId } from '@/lib/workbench/images/contracts';
import { productImages } from '@/lib/workbench/images/execution';
import { imageRoute, body, json, type ImageParams } from '@/lib/workbench/images/http';

export function POST(request: Request, context: ImageParams) {
  return imageRoute(request, 'run', async (scope) => {
    await body(request, z.strictObject({}));
    const plan = await productImages.reconcile(scope, imageId.parse((await context.params).id));
    return json(plan);
  });
}
