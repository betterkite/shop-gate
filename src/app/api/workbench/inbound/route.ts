import { body, reply, scoped } from '@/app/api/workbench/connections/request';
import { channelPage, configure, dashboard } from '@/lib/workbench/inbound/configuration';
import { command } from '@/lib/workbench/inbound/contracts';

export const dynamic = 'force-dynamic';

export function GET(req: Request) {
  return reply(async () =>
    dashboard(await scoped(req, 'read'), channelPage(Object.fromEntries(new URL(req.url).searchParams))),
  );
}

export function POST(req: Request) {
  return reply(async () => {
    const scope = await scoped(req, 'read');
    const data = await body(req, command);
    await configure(scope, data);
    return { saved: true };
  });
}
