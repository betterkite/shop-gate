import { binaryKind, binaryRows, indexedText } from '@/lib/workbench/documents/binary';
import { maxChatFileBytes } from '@/lib/workbench/chat/file-contracts';
import { MAX_BYTES } from '@/lib/workbench/library/types';
import { requireWorkbenchAccess } from '@/lib/workbench/access';
import { json, libraryError, libraryScope, readBytes, readText } from '@/lib/workbench/library/http';
import { createAsset } from '@/lib/workbench/library/repository';
import { importName } from '@/lib/workbench/library/validation';

export async function POST(request: Request) {
  try {
    const { workspace, params } = libraryScope(request);
    const { workspaceId, actorId } = await requireWorkbenchAccess(request.headers, workspace, 'edit');
    const name = importName(params.get('filename'));
    const format = binaryKind(name);
    const text = format
      ? indexedText(await binaryRows(format, await readBytes(request, 'application/octet-stream', maxChatFileBytes), request.signal), MAX_BYTES)
      : await readText(request, 'application/octet-stream');
    return json(
      await createAsset(
        workspaceId,
        actorId,
        params.get('title') || name.slice(0, 150).toWellFormed(),
        text,
        name,
      ),
      201,
    );
  } catch (error) {
    return libraryError(error);
  }
}
