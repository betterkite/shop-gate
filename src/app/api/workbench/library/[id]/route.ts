import { requireWorkbenchAccess } from '@/lib/workbench/access';
import {
  json,
  libraryError,
  libraryScope,
  readObject,
  selectedVersion,
  type LibraryParams,
} from '@/lib/workbench/library/http';
import { changeAsset } from '@/lib/workbench/library/repository';
import { getLibraryDetail } from '@/lib/workbench/library/runtime';

export async function GET(request: Request, context: LibraryParams) {
  try {
    const { workspace, params, editing } = libraryScope(request);
    const { workspaceId } = await requireWorkbenchAccess(
      request.headers,
      workspace,
      editing ? 'edit' : 'read',
    );
    return json(
      await getLibraryDetail(workspaceId, (await context.params).id, editing, selectedVersion(params)),
    );
  } catch (error) {
    return libraryError(error);
  }
}
export async function POST(request: Request, context: LibraryParams) {
  try {
    const { workspace } = libraryScope(request);
    const { workspaceId, actorId } = await requireWorkbenchAccess(request.headers, workspace, 'edit');
    return json(
      await changeAsset(
        workspaceId,
        actorId,
        (await context.params).id,
        await readObject(request, workspaceId),
      ),
    );
  } catch (error) {
    return libraryError(error);
  }
}
