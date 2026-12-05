import { headers } from 'next/headers';
import { requireWorkbenchAccess, workbenchError } from '@/lib/workbench/access';
import { channelPage, dashboard } from '@/lib/workbench/inbound/configuration';
import { ChannelsPanel } from './channels-panel';

export const dynamic = 'force-dynamic';
export const metadata = { title: '消息渠道 · Shop Gate' };

export default async function ChannelsPage({
  searchParams,
}: {
  searchParams: Promise<{
    workspace_id?: string;
    notice_id?: string;
    channel_id?: string;
    recent_before?: string;
    notice_before?: string;
  }>;
}) {
  try {
    const params = await searchParams;
    const { workspace_id } = params;
    const page = channelPage(params);
    const scope = await requireWorkbenchAccess(await headers(), workspace_id, 'read');
    return (
      <ChannelsPanel
        key={JSON.stringify([scope.workspaceId, scope.actorId, page])}
        initial={await dashboard(scope, page)}
      />
    );
  } catch (error) {
    const { message } = await workbenchError(error).json();
    return (
      <p role="alert" className="p-5 text-sm">
        {message}
      </p>
    );
  }
}
