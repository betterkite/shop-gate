import { confirmation, imageId } from '@/lib/workbench/images/contracts';
import { productImages } from '@/lib/workbench/images/execution';
import { imageRoute, body, json, type ImageParams } from '@/lib/workbench/images/http';

export function POST(request: Request, context: ImageParams) {
  return imageRoute(request, 'run', async (scope) => {
    const plan = await productImages.confirm(
      scope,
      imageId.parse((await context.params).id),
      await body(request, confirmation),
    );
    return json(plan, plan.state === 'running' || plan.state === 'unknown' ? 202 : 200);
  });
}
