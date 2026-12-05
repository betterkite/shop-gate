import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { assetHref } from '../images/contracts';
import { referencePath } from '../library/types';
import type { Scope } from '../chat/contracts';

export const fileGroups = {
  document: '知识库文件',
  chat: '我的对话文件',
  reference: '我的参考图',
  result: '我的成图',
};
export type Group = keyof typeof fileGroups;
export interface FileItem {
  id: string;
  kind: Group;
  name: string;
  version: number | null;
  bytes: number;
  created: Date;
}
export function fileLinks(ws: string, f: FileItem) {
  if (f.kind === 'reference' || f.kind === 'result')
    return { view: assetHref(ws, f.id, f.kind), download: assetHref(ws, f.id, f.kind, true) };
  const query = new URLSearchParams({ workspace_id: ws });
  if (f.kind === 'document') {
    query.set('version', String(f.version));
    return {
      view: referencePath(ws, f.id, f.version!),
      download: '/api/workbench/library/' + encodeURIComponent(f.id) + '/download?' + query,
    };
  }
  const view = '/api/workbench/chat/files/' + encodeURIComponent(f.id) + '?' + query;
  return { view, download: view + '&download=1' };
}
export async function workspaceFiles(
  { workspaceId: ws, actorId: actor }: Scope,
  q: string,
  group: Group | undefined,
  page: number,
) {
  const where = Prisma.sql`WHERE strpos(lower(name),lower(${q}))>0 ${group ? Prisma.sql`AND kind=${group}` : Prisma.empty}`;
  const rows = await prisma.$queryRaw<FileItem[]>`SELECT * FROM (
    SELECT id,'chat'::text kind,name,NULL::int version,size_bytes AS bytes,created_at AS created
      FROM workbench_chat_files WHERE workspace_id=${ws} AND actor_id=${actor}
    UNION ALL SELECT id,'reference','参考图 · ' || width || ' × ' || height || ' · ' || substr(id,1,8),NULL,size_bytes,created_at
      FROM workbench_image_references WHERE workspace_id=${ws} AND actor_id=${actor}
    UNION ALL SELECT id,'result',(CASE purpose WHEN 'listing' THEN '商品主图' WHEN 'scene' THEN '场景图' ELSE '细节图' END)
      || ' · ' || substr(series_id,1,8),version,octet_length(result),created_at
      FROM workbench_image_plans WHERE workspace_id=${ws} AND actor_id=${actor} AND state='complete'
    UNION ALL SELECT i.id,'document',i.filename,v.version,octet_length(v.body),p.created_at
      FROM workbench_library_items i JOIN workbench_library_versions v ON
        (i.workspace_id,i.id,i.published_version)=(v.workspace_id,v.item_id,v.version)
      JOIN workbench_library_decisions p ON (p.workspace_id,p.item_id,p.version)=(v.workspace_id,v.item_id,v.version) AND p.action='publish'
      WHERE i.workspace_id=${ws} AND i.kind='document'
    ) files ${where} ORDER BY created DESC,kind,id LIMIT 21 OFFSET ${(page - 1) * 20}`;
  return { rows: rows.slice(0, 20), more: rows.length > 20 };
}
