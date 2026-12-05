import { headers } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { requireWorkbenchAccess, workbenchError } from '@/lib/workbench/access';
import { historyCursors } from '@/lib/workbench/connections/history';
import { connectionQuery } from '@/lib/workbench/connections/types';
import { connectionDashboard } from '@/lib/workbench/connections/store';
import { canManageBusiness } from '@/lib/workbench/connections/business-management';
import { ConnectionsPanel } from './connections-panel';

export const metadata = { title: '连接管理 · Shop Gate' };
export const dynamic = 'force-dynamic';

export default async function ConnectionsPage({ searchParams }: { searchParams: Promise<{ workspace_id?: string; tab?: string; inbox_cursor?: string | string[]; activity_cursor?: string | string[] }> }) {
  const params = await searchParams;
  const { workspace_id } = params;
  const tab = params.tab === 'activity' ? 'activity' : 'inbox';
  let access;
  try {
    access = await requireWorkbenchAccess(await headers(), workspace_id, 'read');
  } catch (error) {
    const response = workbenchError(error);
    return <p role="alert" className="p-6 text-sm">{(await response.json()).message}</p>;
  }
  const latest = '/workbench/connections?' + connectionQuery(access.workspaceId, {}, tab);
  let canonical: string;
  try {
    const cursors = historyCursors(params);
    canonical = '/workbench/connections?' + connectionQuery(access.workspaceId, cursors, tab);
    if (workspace_id) {
      const data = await connectionDashboard(access.workspaceId, cursors);
      const canManage = await canManageBusiness(access);
      return <>{canManage && <Link className="inline-block px-5 py-2 text-primary underline" href={'/workbench/connections/rules?'+new URLSearchParams({workspace_id:access.workspaceId})}>管理助手经营工具权限</Link>}<ConnectionsPanel canManageBusiness={canManage} key={access.workspaceId} workspaceId={access.workspaceId} actorId={access.actorId}
        initial={data} cursors={cursors} tab={tab} /></>;
    }
  } catch (error) {
    return <div role="alert" className="space-y-2 p-6 text-sm"><p>{(await workbenchError(error).json()).message}</p>
      <Link href={latest} scroll={false} className="text-primary underline">返回最新记录</Link></div>;
  }
  redirect(canonical);
}
