import { headers } from 'next/headers';
import { requireWorkbenchAccess, workbenchError, WorkbenchProblem } from '@/lib/workbench/access';
import { modelServiceOptions } from '@/lib/workbench/model-connections/profile';
import { modelConnections, requireManager } from '@/lib/workbench/model-connections/store';
import { ModelConnectionPanel } from './panel';

export const dynamic = 'force-dynamic';
export default async function ModelConnectionsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  try {
    const { workspace_id: ws } = await searchParams;
    if (Array.isArray(ws)) throw new WorkbenchProblem(400, '请选择一个工作区。');
    const scope = await requireWorkbenchAccess(await headers(), ws, 'edit');
    await requireManager(scope);
    return (
      <section className="mx-auto w-full max-w-4xl space-y-4">
        <h1 className="text-2xl font-semibold">工作区模型连接</h1>
        <ModelConnectionPanel
          key={scope.workspaceId}
          workspaceId={scope.workspaceId}
          actorId={scope.actorId}
          models={modelServiceOptions()}
          connections={await modelConnections(scope.workspaceId, false)}
        />
      </section>
    );
  } catch (e) {
    return (
      <p role="alert" className="rounded border p-4">
        {(await workbenchError(e).json()).error}
      </p>
    );
  }
}
