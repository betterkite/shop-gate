import { requireWorkbenchAccess } from '@/lib/workbench/access';
import { json, libraryError, libraryScope, readObject, selectedVersion } from '@/lib/workbench/library/http';
import { createAsset } from '@/lib/workbench/library/repository';
import { browseLibrary } from '@/lib/workbench/library/runtime';
import { kindLabels, type LibraryKind } from '@/lib/workbench/library/types';
import { LibraryError, pageOffset } from '@/lib/workbench/library/validation';

export async function GET(request: Request) {
  try {
    const { workspace, params, editing } = libraryScope(request);
    const { workspaceId } = await requireWorkbenchAccess(
      request.headers,
      workspace,
      editing ? 'edit' : 'read',
    );
    const kind = params.get('kind') || undefined;
    if (kind && !Object.hasOwn(kindLabels, kind)) throw new LibraryError(400, '资料类型无效。');
    const offset = pageOffset(params.get('offset'));
    return json(
      await browseLibrary(workspaceId, {
        kind: kind as LibraryKind | undefined,
        query: params.get('q') || '',
        editing,
        offset,
        version: selectedVersion(params),
      }),
    );
  } catch (error) {
    return libraryError(error);
  }
}
export async function POST(request: Request) {
  try {
    const { workspace } = libraryScope(request);
    const { workspaceId, actorId } = await requireWorkbenchAccess(request.headers, workspace, 'edit');
    const input = await readObject(request, workspaceId);
    return json(await createAsset(workspaceId, actorId, input.title, input.text), 201);
  } catch (error) {
    return libraryError(error);
  }
}
