import { z } from 'zod';
import { requireWorkbenchAccess } from '@/lib/workbench/access';
import { libraryError, libraryScope } from '@/lib/workbench/library/http';
import { importedPackage } from '@/lib/workbench/library/skill-sharing/store';

export async function GET(request: Request) {
  try {
    const { workspace, editing, params } = libraryScope(request);
    const { workspaceId } = await requireWorkbenchAccess(
      request.headers,
      workspace,
      editing ? 'edit' : 'read',
    );
    const id = z
      .string()
      .regex(/^shared-skill-[a-f0-9-]{36}$/)
      .parse(params.get('id'));
    const pkg = await importedPackage(workspaceId, id, editing);
    return new Response(new Uint8Array(pkg.archive).buffer, {
      headers: {
        'Content-Type': 'application/gzip',
        'Content-Disposition': 'attachment; filename="' + pkg.filename + '"',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        ETag: '"' + pkg.digest + '"',
      },
    });
  } catch (error) {
    return libraryError(error);
  }
}
