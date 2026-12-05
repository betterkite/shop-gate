import { createHash } from 'node:crypto';
import { z } from 'zod';
import { WorkbenchProblem } from '@/lib/workbench/access';

export const token = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const entry = z.strictObject({
  id: token,
  workspaceId: z.string().regex(/^[a-zA-Z0-9_.:-]{1,120}$/),
  label: z.string().trim().min(1).max(120),
  spaceId: z.string().regex(/^\d{1,32}$/),
  rootToken: token,
  siteOrigin: z.string().regex(/^https:\/\/[a-z0-9-]+\.feishu\.cn$/),
  appId: z.string().regex(/^cli_[a-zA-Z0-9]+$/),
  appSecretRef: z.string().regex(/^SHOPGATE_WB_WIKI_SECRET_[A-Z0-9_]{1,80}$/),
});
export type WikiBranch = z.infer<typeof entry> & { revision: string };

export function wikiBranches(
  workspaceId: string,
  raw = process.env.SHOPGATE_WORKBENCH_WIKI_BRANCHES,
): WikiBranch[] {
  if (!raw?.trim()) return [];
  try {
    const entries = z
      .array(entry)
      .max(512)
      .parse(JSON.parse(raw))
      .filter((item) => item.workspaceId === workspaceId);
    if (new Set(entries.map((item) => item.id)).size !== entries.length) throw new Error('duplicate branch');
    return entries.map((item) => ({
      ...item,
      revision: createHash('sha256')
        .update(
          JSON.stringify([
            item.workspaceId,
            item.spaceId,
            item.rootToken,
            item.siteOrigin,
            item.appId,
            item.appSecretRef,
          ]),
        )
        .digest('hex'),
    }));
  } catch {
    throw new WorkbenchProblem(503, '知识库授权目录配置有误，请联系管理员。');
  }
}

export function boundBranch(workspaceId: string, branchId: string, revision: string) {
  const branch = wikiBranches(workspaceId).find((item) => item.id === branchId && item.revision === revision);
  if (!branch) throw new WorkbenchProblem(409, '分支授权已变更，请重新绑定。');
  return branch;
}
