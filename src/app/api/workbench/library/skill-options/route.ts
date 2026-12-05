import { requireWorkbenchAccess } from '@/lib/workbench/access';
import { json, libraryError, libraryScope } from '@/lib/workbench/library/http';
import { browseLibrary, getLibraryDetail } from '@/lib/workbench/library/runtime';
import { shippedCatalog } from '@/lib/workbench/library/shipped';
import { pageOffset } from '@/lib/workbench/library/validation';

export async function GET(request: Request) {
  try {
    const { workspace, params } = libraryScope(request);
    const { workspaceId } = await requireWorkbenchAccess(request.headers, workspace, 'read');
    const offset = pageOffset(params.get('offset'));
    const page = await browseLibrary(workspaceId, {
      kind: 'skill',
      query: (params.get('q') ?? '').slice(0, 120),
      offset,
    });
    const catalog = await shippedCatalog();
    const options = await Promise.all(
      page.entries.map(async (item) => {
        const versions = item.id.startsWith('skill-')
          ? catalog.filter((v) => v.id === item.id)
          : [await getLibraryDetail(workspaceId, item.id, false, item.version)];
        return versions.flatMap((v) =>
          v.packageSha256
            ? [
                {
                  id: v.id,
                  version: v.version,
                  digest: v.packageSha256,
                  label: v.title + ' · v' + v.versionLabel,
                },
              ]
            : [],
        );
      }),
    );
    return json({
      items: options.flat(),
      nextOffset: page.hasMore ? offset + page.entries.length : null,
    });
  } catch (e) {
    return libraryError(e);
  }
}
