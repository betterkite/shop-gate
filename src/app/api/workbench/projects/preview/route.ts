import { workbenchError } from '@/lib/workbench/access';
import { previewQuery, queryObject } from '@/lib/workbench/projects/contracts';
import { previewDocument } from '@/lib/workbench/projects/preview';
export const dynamic = 'force-dynamic';
export async function GET(request: Request) {
  try {
    const q = previewQuery.parse(queryObject(new URL(request.url).searchParams));
    const html = await previewDocument(request.headers, q.workspace_id, q.project_id, q.revision);
    return new Response(html, {
      headers: {
        // Only the studio's sandboxed srcdoc renders this verified document.
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'private, no-store',
        'Content-Security-Policy':
          "sandbox; default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      },
    });
  } catch (err) {
    return workbenchError(err);
  }
}
