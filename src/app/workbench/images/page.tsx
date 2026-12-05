import { headers } from 'next/headers';
import {
  requireWorkbenchAccess,
  workbenchError,
  WorkbenchProblem,
  type WorkbenchMode,
} from '@/lib/workbench/access';
import { listReferences } from '@/lib/workbench/images/assets';
import { imageId } from '@/lib/workbench/images/contracts';
import { monthlyImageUsage } from '@/lib/workbench/images/usage';
import { getPlan, listPlans } from '@/lib/workbench/images/plans';
import { imageSettings } from '@/lib/workbench/images/settings';
import { ImageStudio } from './studio';

export const dynamic = 'force-dynamic';
export const metadata = { title: '商品图工作室 · Shop Gate' };
export default async function ImagesPage({
  searchParams,
}: {
  searchParams: Promise<{ workspace_id?: string | string[]; plan_id?: string | string[] }>;
}) {
  const { workspace_id: workspace, plan_id: selectedId } = await searchParams;
  if (Array.isArray(workspace)) return <p role="alert">请选择一个工作区。</p>;
  try {
    const requestHeaders = await headers();
    const scope = await requireWorkbenchAccess(requestHeaders, workspace, 'read');
    async function allowed(mode: WorkbenchMode) {
      try {
        await requireWorkbenchAccess(requestHeaders, scope.workspaceId, mode);
        return true;
      } catch (error) {
        if (workbenchError(error).status !== 403) throw error;
        return false;
      }
    }
    const selected = selectedId === undefined ? null : await getPlan(scope, imageId.parse(selectedId));
    const [canEdit, canRun, references, usage, history] = await Promise.all([
      allowed('edit'),
      allowed('run'),
      listReferences(scope),
      monthlyImageUsage(scope),
      listPlans(scope, 0, selected?.seriesId),
    ]);
    let enabled = true;
    try {
      imageSettings(scope.workspaceId);
    } catch (e) {
      if (!(e instanceof WorkbenchProblem)) throw e;
      enabled = false;
    }
    return (
      <section className="mx-auto max-w-5xl space-y-5">
        <h1 className="text-2xl font-semibold tracking-tight">商品图工作室</h1>
        <ImageStudio
          key={scope.workspaceId + '/' + scope.actorId + '/' + (selected?.id ?? '')}
          workspaceId={scope.workspaceId}
          references={references}
          history={{ ...history, usage }}
          initialPlan={selected}
          canEdit={canEdit}
          canRun={canRun}
          enabled={enabled}
        />
      </section>
    );
  } catch (error) {
    return (
      <p role="alert" className="rounded-lg border p-4">
        {(await workbenchError(error).json()).message}
      </p>
    );
  }
}
