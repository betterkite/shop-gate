import { z } from 'zod';
import { imageId } from '@/lib/workbench/images/contracts';
import { getAsset } from '@/lib/workbench/images/assets';
import { imageRoute, type ImageParams } from '@/lib/workbench/images/http';

export function GET(request: Request, context: ImageParams) {
  return imageRoute(request, 'read', async (scope, query) => {
    const id = imageId.parse((await context.params).id);
    const kind = z.enum(['reference', 'result']).parse(query.get('kind'));
    const { bytes, mime } = await getAsset(scope, id, kind);
    const ext = mime === 'image/jpeg' ? 'jpg' : mime.split('/')[1];
    const download = z.enum(['0', '1']).parse(query.get('download') ?? '0');
    const disposition = download === '1' ? 'attachment' : 'inline';
    return new Response(new Uint8Array(bytes), {
      headers: {
        'Content-Type': mime,
        'Content-Disposition': disposition + '; filename="product-' + id + '.' + ext + '"',
        'Content-Length': String(bytes.length),
        'Cache-Control': 'private, no-store',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'X-Content-Type-Options': 'nosniff',
        'Cross-Origin-Resource-Policy': 'same-origin',
      },
    });
  });
}
