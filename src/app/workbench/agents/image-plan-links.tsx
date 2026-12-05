import { imageId, planHref } from '@/lib/workbench/images/contracts';

export function ImagePlanLinks({ text, workspaceId }: { text: string; workspaceId: string }) {
  const ids = new Set<string>();
  // Accept only the internal plan route and current workspace. Rebuild each link from parsed fields.
  for (const match of text.matchAll(
    /\/workbench\/images\?workspace_id=([\w.%:+-]+)&plan_id=([\da-f-]{36})\b/gi,
  )) {
    const query = new URLSearchParams(match[0].slice(match[0].indexOf('?') + 1));
    const id = imageId.safeParse(query.get('plan_id'));
    if (query.get('workspace_id') === workspaceId && id.success) ids.add(id.data);
  }
  if (!ids.size) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-2">
      {[...ids].map((id) => (
        <a
          key={id}
          className="rounded-md border px-3 py-1.5 text-sm font-medium text-primary"
          href={planHref(workspaceId, id)}
        >
          查看商品图方案 · {id.slice(0, 8)}
        </a>
      ))}
    </div>
  );
}
