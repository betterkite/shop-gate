import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import {
  withPiAgentWorkspaceResourceLock,
  PiAgentWorkspaceResourceLockError,
} from '@/lib/agent/runtime/workspace-resource-lock';
import { assertManagedWorkspaceExists } from '@/lib/data-agent/workspace-path';
import {
  FileBrowserError,
  isSensitiveProjectPath,
  readProjectFileContent,
} from '@/lib/services/file-browser';
import { WorkbenchProblem } from '../access';
import { allowed, projectAccess, unavailable } from '../projects/access';
import { selectedRevision, readArtifact } from '../projects/results';
import {
  byteLength,
  maxFileBytes,
  maxBundleBytes,
  validPath,
  type Scope,
  type Source,
  type StudioFile,
} from './contracts';
import { fromImported, fromTemplate } from './templates';

export function importablePath(path: string) {
  return (
    validPath(path) &&
    !isSensitiveProjectPath(path) &&
    (/^(?:public\/|data_file\/final\/)/.test(path) ||
      path === 'app/globals.css' ||
      /^(?:index\.html|(?:styles?|main|app)\.css|(?:app|main|script)\.js|data\.(?:csv|json))$/i.test(path))
  );
}
export async function sourceAccess(headers: Headers, ws: string, id: string, readFiles: boolean) {
  const { project } = await projectAccess(headers, ws, id);
  if (readFiles && !(await allowed(headers, 'project.source.read', id))) throw unavailable();
  return project;
}
export async function loadSource(headers: Headers, scope: Scope, source: Source) {
  const projectId =
    source.project_id ?? (scope.workspaceId.startsWith('account:') ? null : scope.workspaceId);
  const project = projectId
    ? await sourceAccess(headers, scope.workspaceId, projectId, source.kind !== 'template')
    : null;
  if (source.kind === 'template') return { projectId, bundle: fromTemplate(source.template) };
  if (!project) throw unavailable();
  const files: StudioFile[] = [];
  let total = 0;
  function add(path: string, content: string) {
    const bytes = byteLength(content);
    total += bytes;
    if (bytes > maxFileBytes || total > maxBundleBytes)
      throw new WorkbenchProblem(413, '选定的项目文件超出工坊大小限制。');
    files.push({ path, content });
  }
  if (source.kind === 'result') {
    const { rev } = await selectedRevision(headers, scope.workspaceId, project.id, source.revision);
    for (const index of source.indices) {
      const item = rev.files[index];
      if (!item || !validPath(item.path)) throw unavailable();
      if (item.bytes > maxFileBytes || total + item.bytes > maxBundleBytes)
        throw new WorkbenchProblem(413, '选定的成果超出工坊大小限制。');
      const value = await readArtifact(headers, scope.workspaceId, project.id, source.revision, index);
      add(value.path, value.content);
    }
  } else {
    if (!source.paths.every(importablePath))
      throw new WorkbenchProblem(422, '请选择项目中的静态页面、样式、脚本或数据成果。');
    try {
      const root = await assertManagedWorkspaceExists(project.id, project.repoPath);
      const canonical = await realpath(root);
      await withPiAgentWorkspaceResourceLock(
        root,
        async () => {
          for (const path of source.paths) {
            const target = join(canonical, path);
            if ((await realpath(target)) !== target) throw unavailable();
            const value = await readProjectFileContent(project.id, path);
            add(value.path, value.content);
          }
        },
        { waitTimeoutMs: 1000, metadata: { purpose: 'other', projectId: project.id } },
      );
    } catch (error) {
      if (error instanceof WorkbenchProblem) throw error;
      if (error instanceof PiAgentWorkspaceResourceLockError)
        throw new WorkbenchProblem(409, '项目文件正在更新，请稍后导入。');
      if (error instanceof FileBrowserError && error.message.toLowerCase().includes('large'))
        throw new WorkbenchProblem(413, '项目文件超出工坊大小限制。');
      throw unavailable();
    }
  }
  await sourceAccess(headers, scope.workspaceId, project.id, true);
  return { projectId: project.id, bundle: fromImported(files) };
}
