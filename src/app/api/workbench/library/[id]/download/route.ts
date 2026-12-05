import { requireWorkbenchAccess } from '@/lib/workbench/access';
import {
  libraryError,
  libraryScope,
  selectedVersion,
  type LibraryParams,
} from '@/lib/workbench/library/http';
import { getLibraryDetail } from '@/lib/workbench/library/runtime';

export async function GET(request: Request, context: LibraryParams) {
  try {
    const { workspace, params, editing } = libraryScope(request);
    const { workspaceId } = await requireWorkbenchAccess(
      request.headers,
      workspace,
      editing ? 'edit' : 'read',
    );
    const item = await getLibraryDetail(
      workspaceId,
      (await context.params).id,
      editing,
      selectedVersion(params),
    );
    const safeName = (item.filename || item.title.slice(0, 120).toWellFormed() + '.txt').replace(
      /[/\\:*?"<>|\r\n]/g,
      '_',
    );
    const filename = /\.(txt|md|markdown|csv|tsv|log|json)$/i.test(safeName) ? safeName : safeName + '.txt';
    return new Response(item.text, {
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': 'sandbox',
        'Content-Disposition':
          'attachment; filename="library.txt"; filename*=UTF-8\'\'' +
          encodeURIComponent(filename).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16)),
      },
    });
  } catch (error) {
    return libraryError(error);
  }
}
