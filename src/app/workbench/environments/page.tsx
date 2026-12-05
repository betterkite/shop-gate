import Link from 'next/link';
import { headers } from 'next/headers';
import { requireWorkbenchAccess, WorkbenchProblem } from '@/lib/workbench/access';
import { fileRunners } from '@/lib/workbench/environments/choices';
import { workbenchHref } from '@/lib/workbench/navigation';
import { z } from 'zod';
import { recheckWorkbenchActor } from '@/lib/workbench/access';
import { environmentDefault, isEnvironmentOwner, listInstances } from '@/lib/workbench/environments/instances';
import { Instances } from './instances';
import { Volume } from './volume';
export const metadata = { title: '项目运行环境 · Shop Gate' };
export default async function Environments({
  searchParams,
}: {
  searchParams: Promise<{ workspace_id?: string; chat_id?: string }>;
}) {
  try {
    const params=await searchParams;
    const chatId=z.uuid().optional().safeParse(params.chat_id);
    if (!chatId.success) throw new WorkbenchProblem(400,'对话编号无效。');
    const s=await requireWorkbenchAccess(await headers(),params.workspace_id,'read');
    async function allowed(mode:'edit'|'run') {
      try { await recheckWorkbenchActor(s.workspaceId,s.actorId,mode); return true; }
      catch(error) { if(error instanceof WorkbenchProblem && error.status===403) return false; throw error; }
    }
    const [runners,selection,owner,canEdit,canRun,rows]=await Promise.all([fileRunners(s.workspaceId),
      environmentDefault(s.workspaceId),isEnvironmentOwner(s),allowed('edit'),allowed('run'),listInstances(s,chatId.data)]);
    const ordered=[...runners].sort((a,b)=>Number(b.id===selection.id)-Number(a.id===selection.id));
    const invalidDefault=Boolean(selection.id && !runners.some(r=>r.id===selection.id));
    return (
      <main className="mx-auto max-w-4xl space-y-5">
        <h1 className="text-3xl font-semibold">项目运行环境</h1>
        <p className="text-muted-foreground">
          从已授权的项目目录读取经营资料，预览文本、核对列统计，或选择已注册的业务报表模板运行分组汇总。
        </p>
        <Instances key={s.workspaceId+selection.revision} ws={s.workspaceId} runners={runners} selection={selection} canManage={owner && canEdit}
          canRun={canRun} chatId={chatId.data} rows={rows.map(r=>({...r,started:r.started.toISOString(),expires:r.expires.toISOString(),ended:r.ended?.toISOString()??null}))}/>
        {runners.length ? (
          <Volume key={s.workspaceId+selection.revision} ws={s.workspaceId} runners={ordered} requireSelection={invalidDefault} />
        ) : (
          <p className="rounded-xl border bg-card p-5">
            当前空间还没有启用文件目录。请由管理员配置空间专用的运行环境，再到连接器中绑定。
          </p>
        )}
        <Link className="text-sm text-primary" href={workbenchHref('/workbench/connections', s.workspaceId)}>
          查看连接器
        </Link>
      </main>
    );
  } catch (e) {
    if (e instanceof WorkbenchProblem) return <p role="alert">{e.message}</p>;
    throw e;
  }
}
