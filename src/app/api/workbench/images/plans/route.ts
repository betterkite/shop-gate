import { z } from 'zod';
import { imageId, planInput } from '@/lib/workbench/images/contracts';
import { monthlyImageUsage } from '@/lib/workbench/images/usage';
import { createPlan, listPlans } from '@/lib/workbench/images/plans';
import { imageRoute, body, json } from '@/lib/workbench/images/http';

export function GET(request: Request) {
  return imageRoute(request, 'read', async (scope, query) => {
    const offset = z.coerce
      .number()
      .int()
      .min(0)
      .max(2147483647)
      .parse(query.get('offset') ?? 0);
    const series = query.has('series_id') ? imageId.parse(query.get('series_id')) : undefined;
    const [history, usage] = await Promise.all([
      listPlans(scope, offset, series, query.get('awaiting_receipt') === '1'),
      monthlyImageUsage(scope),
    ]);
    return json({ ...history, usage });
  });
}
export function POST(request: Request) {
  return imageRoute(request, 'edit', async (scope) =>
    json(await createPlan(scope, await body(request, planInput)), 201),
  );
}
