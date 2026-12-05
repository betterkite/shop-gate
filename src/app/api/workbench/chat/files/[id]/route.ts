import { z } from 'zod';
import { scoped } from '@/app/api/workbench/connections/request';
import { workbenchError } from '@/lib/workbench/access';
import { readChatFile, removeUnusedFile } from '@/lib/workbench/chat/files';

export const dynamic = 'force-dynamic';
type Params = { params: Promise<{ id: string }> };

export async function GET(req: Request, { params }: Params) {
  try {
    const scope = await scoped(req, 'read');
    const file = await readChatFile(scope, z.uuid().parse((await params).id));
    const download = new URL(req.url).searchParams.get('download') === '1';
    const name = encodeURIComponent(file.name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
    return new Response(new Uint8Array(file.content), {
      headers: {
        'Content-Type': (download ? file.mime : 'text/plain') + '; charset=utf-8',
        'Content-Disposition':
          (download ? 'attachment' : 'inline') + '; filename="chat-file"; filename*=UTF-8\'\'' + name,
        'Content-Length': String(file.content.length),
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cross-Origin-Resource-Policy': 'same-origin',
      },
    });
  } catch (error) {
    return workbenchError(error);
  }
}

export async function DELETE(req: Request, { params }: Params) {
  try {
    await removeUnusedFile(await scoped(req, 'run'), z.uuid().parse((await params).id));
    return new Response(null, { status: 204, headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return workbenchError(error);
  }
}
