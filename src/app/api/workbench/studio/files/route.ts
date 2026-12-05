import { lstat, opendir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  PiAgentWorkspaceResourceLockError,
  withPiAgentWorkspaceResourceLock,
} from '@/lib/agent/runtime/workspace-resource-lock';
import { assertManagedWorkspaceExists } from '@/lib/data-agent/workspace-path';
import { WorkbenchProblem, workbenchError } from '@/lib/workbench/access';
import { queryObject, scope } from '@/lib/workbench/projects/contracts';
import { unavailable } from '@/lib/workbench/projects/access';
import { importablePath, sourceAccess } from '@/lib/workbench/studio/import';
import { validPath } from '@/lib/workbench/studio/contracts';
import type { ProjectFileEntry } from '@/types/backend/files';

export const dynamic = 'force-dynamic';
function directory(path: string) {
  if (path === '.') return true;
  return (
    (['app', 'public', 'data_file', 'data_file/final'].includes(path) ||
      /^(public\/|data_file\/final\/)/.test(path)) &&
    validPath(path + '/a.js')
  );
}
const query = z.strictObject({
  ...scope,
  path: z.string().refine(directory).default('.'),
  offset: z
    .string()
    .regex(/^(0|[1-9]\d{0,6})$/)
    .transform(Number)
    .default(0),
});
async function entries(root: string, path: string) {
  const dir = join(root, path);
  if ((await realpath(dir)) !== dir) throw unavailable();
  const rows: ProjectFileEntry[] = [];
  let count = 0;
  for await (const item of await opendir(dir)) {
    if (++count > 1024) throw new WorkbenchProblem(413, '此目录条目较多，请直接输入要导入的文件路径。');
    const relative = path === '.' ? item.name : path + '/' + item.name;
    if (item.isDirectory() && directory(relative))
      rows.push({ path: relative, name: item.name, type: 'directory' });
    if (item.isFile() && importablePath(relative)) {
      const stat = await lstat(join(dir, item.name));
      if (stat.isFile()) rows.push({ path: relative, name: item.name, type: 'file', size: stat.size });
    }
  }
  return rows.sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
}
export async function GET(req: Request) {
  try {
    const q = query.parse(queryObject(new URL(req.url).searchParams));
    const project = await sourceAccess(req.headers, q.workspace_id, q.project_id, true);
    let rows: ProjectFileEntry[];
    try {
      const root = await realpath(await assertManagedWorkspaceExists(project.id, project.repoPath));
      rows = await withPiAgentWorkspaceResourceLock(root, () => entries(root, q.path), {
        waitTimeoutMs: 1000,
        metadata: { purpose: 'other', projectId: project.id },
      });
    } catch (e) {
      if (e instanceof WorkbenchProblem) throw e;
      if (e instanceof PiAgentWorkspaceResourceLockError)
        throw new WorkbenchProblem(409, '项目文件正在更新，请稍后重试。');
      throw unavailable();
    }
    await sourceAccess(req.headers, q.workspace_id, q.project_id, true);
    return Response.json(
      { rows: rows.slice(q.offset, q.offset + 25), more: rows.length > q.offset + 25 },
      {
        headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' },
      },
    );
  } catch (err) {
    return workbenchError(err);
  }
}
