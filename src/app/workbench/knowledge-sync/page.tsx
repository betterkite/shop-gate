import Link from 'next/link';
import { headers } from 'next/headers';
import { BookOpen } from 'lucide-react';
import {
  requireWorkbenchAccess,
  recheckWorkbenchActor,
  workbenchError,
  WorkbenchProblem,
} from '@/lib/workbench/access';
import { agentChoice, agentChoices, bindingStatus } from '@/lib/workbench/knowledge-sync/bindings';
import { canManageWiki } from '@/lib/workbench/knowledge-sync/management';
import { wikiBranches } from '@/lib/workbench/knowledge-sync/catalog';
import { offsetOf } from '@/lib/workbench/knowledge-sync/http';
import { visibleWikiBranches } from '@/lib/workbench/knowledge-sync/query';
import { BranchControls, KnowledgeBrowser } from './panel';

export const dynamic = 'force-dynamic';

async function canRunInWorkspace(workspaceId: string, actorId: string) {
  try {
    await recheckWorkbenchActor(workspaceId, actorId, 'run');
    return true;
  } catch (error) {
    if (error instanceof WorkbenchProblem && error.status === 403) return false;
    throw error;
  }
}

export default async function KnowledgeSyncPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  try {
    const raw = await searchParams;
    if ([raw.workspace_id, raw.agent_id, raw.offset].some(Array.isArray))
      throw new WorkbenchProblem(400, '请指定单个工作区和助手。');
    const params = new URLSearchParams(
      Object.entries(raw).filter((pair): pair is [string, string] => typeof pair[1] === 'string'),
    );
    const access = await requireWorkbenchAccess(await headers(), params.get('workspace_id'));
    const { workspaceId, actorId } = access;
    const offset = offsetOf(params);
    const [roster, canRun, canManage] = await Promise.all([
      agentChoices(workspaceId, offset),
      canRunInWorkspace(workspaceId, actorId),
      canManageWiki(workspaceId, actorId),
    ]);
    const requested = params.get('agent_id');
    const agent = requested ? await agentChoice(workspaceId, requested) : roster.agents[0];
    const agents =
      agent && !roster.agents.some((row) => row.id === agent.id) ? [agent, ...roster.agents] : roster.agents;
    const scope = { workspaceId, actorId, agentId: agent?.id ?? '' };
    const [bindings, visible] = await Promise.all([
      canManage && agent ? bindingStatus(workspaceId, agent.id) : [],
      canRun && agent ? visibleWikiBranches(scope) : [],
    ]);
    const branches = canManage
      ? wikiBranches(workspaceId).map(({ id, label, revision }) => ({ id, label, revision }))
      : [];
    const page = (start: number) =>
      '/workbench/knowledge-sync?' +
      new URLSearchParams({ workspace_id: workspaceId, offset: String(start) });
    return (
      <section className="mx-auto w-full max-w-5xl space-y-5 text-foreground">
        <header className="flex items-center gap-3">
          <BookOpen aria-hidden className="size-7 text-primary" />
          <h1 className="text-2xl font-semibold tracking-tight">团队知识库</h1>
        </header>
        <div className="space-y-3 rounded-xl border bg-card p-4">
          <form action="/workbench/knowledge-sync" className="flex flex-wrap items-end gap-3">
            <input type="hidden" name="workspace_id" value={workspaceId} />
            <input type="hidden" name="offset" value={offset} />
            <label className="grid gap-1 text-sm font-medium">
              当前助手
              <select
                name="agent_id"
                defaultValue={agent?.id ?? ''}
                key={agent?.id}
                className="rounded-md border bg-background px-3 py-2"
                disabled={!agents.length}
              >
                {agents.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
            <button disabled={!agents.length} className="rounded-md border px-3 py-2 text-sm">
              切换助手
            </button>
          </form>
          {(offset > 0 || roster.nextOffset !== null) && (
            <nav aria-label="助手分页" className="flex gap-4 text-sm text-primary">
              {offset > 0 && <Link href={page(Math.max(0, offset - 30))}>上一页助手</Link>}
              {roster.nextOffset !== null && <Link href={page(roster.nextOffset)}>下一页助手</Link>}
            </nav>
          )}
          {!agent && (
            <Link
              className="text-sm text-primary underline"
              href={'/workbench/agents?' + new URLSearchParams({ workspace_id: workspaceId })}
            >
              前往助手工作台创建助手
            </Link>
          )}
        </div>
        {agent && canManage && (
          <BranchControls
            key={workspaceId + '/' + agent.id}
            workspaceId={workspaceId}
            agentId={agent.id}
            branches={branches}
            bindings={bindings}
          />
        )}
        {agent && canRun && (
          <KnowledgeBrowser
            key={workspaceId + '/' + agent.id + '/' + visible.map((item) => item.id).join(',')}
            workspaceId={workspaceId}
            agentId={agent.id}
            branches={visible}
          />
        )}
        {agent && !canRun && (
          <p className="text-sm text-muted-foreground">此账号需要工作台运行权限才能查询助手知识。</p>
        )}
      </section>
    );
  } catch (error) {
    const message = (await workbenchError(error).json()).error;
    return (
      <p role="alert" className="rounded-xl border bg-card p-4 text-sm">
        {message}
      </p>
    );
  }
}
