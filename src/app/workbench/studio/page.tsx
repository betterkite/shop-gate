import Link from 'next/link';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { AuthorizationError } from '@/lib/auth/authorization';
import {
  requireWorkbenchAccess,
  recheckWorkbenchActor,
  workbenchError,
  WorkbenchProblem,
  type WorkbenchMode,
} from '@/lib/workbench/access';
import { allowed, projectDirectory } from '@/lib/workbench/projects/access';
import { projectId, receiptId, workspaceId } from '@/lib/workbench/projects/contracts';
import { readQuery, studioUrl, type Scope } from '@/lib/workbench/studio/contracts';
import { studioAccess } from '@/lib/workbench/studio/http';
import { directory, readDraft, readShared } from '@/lib/workbench/studio/store';
import { CreateApp } from './create';
import { Editor, Shared } from './editor';
import { BuildHistory } from './build-history';
import { buildHistory } from '@/lib/workbench/studio/build-store';
import { modelConnections } from '@/lib/workbench/model-connections/store';
import { StudioAssistant } from './assistant';
import { button, link, panel } from './client';

export const metadata = { title: '应用工坊 · Shop Gate' };
export const dynamic = 'force-dynamic';

async function can(scope: Scope, mode: WorkbenchMode) {
  try {
    await recheckWorkbenchActor(scope.workspaceId, scope.actorId, mode);
    return true;
  } catch (e) {
    if ((e instanceof AuthorizationError || e instanceof WorkbenchProblem) && [403, 404].includes(e.status))
      return false;
    throw e;
  }
}
type Params = Record<string, string | string[] | undefined>;
export default async function StudioPage({ searchParams }: { searchParams: Promise<Params> }) {
  const h = await headers(),
    raw = await searchParams;
  if (raw.workspace_id === undefined) {
    const a = await requireWorkbenchAccess(h, undefined, 'read');
    const params: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) if (typeof v === 'string') params[k] = v;
    redirect(studioUrl(a.workspaceId, params));
  }
  try {
    const { project_id, revision, import: initial, ...rest } = raw;
    const q = readQuery.parse(rest);
    const source = z
      .strictObject({
        project: projectId.optional(),
        revision: receiptId.optional(),
        kind: z.literal('result').optional(),
      })
      .parse({ project: project_id, revision, kind: initial });
    const s = await studioAccess(h, workspaceId.parse(q.workspace_id), 'read');
    if (q.share)
      return <Shared ws={s.workspaceId} share={q.share} selected={await readShared(h, s, q.share)} />;
    const canEdit = await can(s, 'edit');
    if (q.id) {
      const data = await readDraft(h, s, q.id, q.version, q.offset);
      const canRun = await can(s, 'run');
      const canBuild = Boolean(
        canEdit && canRun &&
        data.app.projectId &&
        (await allowed(h, 'agent.run', data.app.projectId)) &&
        (await can({ ...s, workspaceId: data.app.projectId }, 'run')),
      );
      const models = canBuild ? (await modelConnections(s.workspaceId,true)).map(({id,revision,model}) => ({id,revision,model})) : [];
      const builds = data.app.projectId ? await buildHistory(s,q.id,0) : null;
      return (
        <Editor
          key={[s.workspaceId, q.id, data.app.head, data.selected.version].join('/')}
          ws={s.workspaceId}
          {...data}
          offset={q.offset}
          canEdit={canEdit}
          canCreateProject={canEdit && canRun && !data.app.projectId && s.workspaceId === 'account:' + s.actorId && await allowed(h, 'project.create')}
          canDeliver={!s.workspaceId.startsWith('account:') && (await can(s, 'deliver'))}
          assistant={
            <>{canRun && (
              <StudioAssistant
                ws={s.workspaceId}
                appId={q.id}
                models={models}
                project={data.app.projectId}
                canBuild={canBuild}
                title={data.selected.title}
                version={data.selected.version}
                bundle={data.selected.bundle}
              />
            )}
            {builds && <BuildHistory ws={s.workspaceId} appId={q.id} initial={builds} canBuild={canBuild}
              inline={process.env.PI_AGENT_DISPATCH_MODE !== 'worker'} />}</>
          }
        />
      );
    }
    const items = await directory(s, q.offset);
    const personal = s.workspaceId.startsWith('account:');
    let projects: { id: string; name: string }[] = [];
    if (personal && canEdit) {
      try {
        projects = (await projectDirectory(h, s.workspaceId, '', 1)).rows;
      } catch (e) {
        if (!(e instanceof WorkbenchProblem && e.status === 403)) throw e;
      }
    }
    return (
      <main className="mx-auto max-w-6xl space-y-6">
        <header>
          <h1 className="text-3xl font-semibold tracking-tight">应用工坊</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {personal ? '个人工作空间' : '项目工作空间'} · 创建、编辑和共享网页应用
          </p>
        </header>
        <div className="grid items-start gap-5 lg:grid-cols-[minmax(16rem,22rem)_minmax(0,1fr)]">
          {canEdit && (
            <CreateApp
              ws={s.workspaceId}
              projects={projects}
              initialProject={source.project}
              revision={source.revision}
              importResults={source.kind === 'result'}
            />
          )}
          <section className={panel + ' space-y-3'}>
            <h2 className="text-lg font-semibold">空间应用</h2>
            {items.rows.map((row) => (
              <Link
                key={row.id}
                prefetch={false}
                href={studioUrl(s.workspaceId, row.mine ? { id: row.id } : { share: row.share! })}
                className="flex items-center justify-between gap-3 rounded-lg border p-3 hover:bg-muted"
              >
                <div className="min-w-0">
                  <p className="break-words font-medium">{row.title}</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {row.mine ? '我的草稿' : '成员共享'} · v{row.version}
                  </p>
                </div>
                <span className={link}>{row.mine ? '打开草稿' : '查看版本'}</span>
              </Link>
            ))}
            {!items.rows.length && <p className="text-sm text-muted-foreground">此页暂无应用。</p>}
            <nav className="flex gap-2" aria-label="应用列表分页">
              {q.offset > 0 && (
                <Link
                  className={button}
                  href={studioUrl(s.workspaceId, { offset: String(Math.max(0, q.offset - 20)) })}
                >
                  上一页
                </Link>
              )}
              {items.more && (
                <Link className={button} href={studioUrl(s.workspaceId, { offset: String(q.offset + 20) })}>
                  下一页
                </Link>
              )}
            </nav>
          </section>
        </div>
      </main>
    );
  } catch (e) {
    const error = workbenchError(e);
    return (
      <main className={panel}>
        <h1 className="text-xl font-semibold">应用工坊</h1>
        <p className="my-3" role="alert">
          {(await error.json()).message}
        </p>
        <Link className={link} href="/workbench/studio">
          返回个人工坊
        </Link>
      </main>
    );
  }
}
