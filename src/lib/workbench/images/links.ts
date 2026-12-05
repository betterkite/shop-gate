import { imageId, planHref } from './contracts';

// Model answers are untrusted. Rebuild the two allowlisted parameters instead of
// turning arbitrary Markdown or a model-selected destination into a clickable link.
export function imagePlanLinks(text: string, workspaceId: string): string[] {
  const links = new Set<string>();
  for (const match of text.matchAll(/(?:^|[\s(（\[<])\/workbench\/images\?([a-z\d_%&=.:~-]+)/gi)) {
    const query = new URLSearchParams(match[1]);
    if (query.size !== 2 || query.get('workspace_id') !== workspaceId) continue;
    const id = imageId.safeParse(query.get('plan_id'));
    if (id.success) links.add(planHref(workspaceId, id.data));
    if (links.size === 4) break;
  }
  return [...links];
}
