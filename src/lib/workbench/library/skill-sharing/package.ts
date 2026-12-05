import { createHash } from 'node:crypto';
import { readArchiveFile } from '../skill-loading/archive';
import path from 'node:path';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { shippedDetail } from '../shipped';

export async function publishedPackage(id: string, version: number, expectedDigest: string) {
  const entry = await shippedDetail(id, version);
  if (
    !entry ||
    entry.kind !== 'skill' ||
    entry.status !== 'published' ||
    !/^skill-[a-z0-9][a-z0-9-]{0,80}$/.test(entry.id) ||
    !/^\d+\.\d+\.\d+$/.test(entry.versionLabel)
  )
    throw new WorkbenchProblem(404, '找不到这个已发布的技能版本。');
  const archive = await readArchiveFile(
    path.join(process.cwd(), '.pi/skill-packages/versions', entry.id.slice(6), entry.versionLabel + '.tgz'),
  );
  const digest = createHash('sha256').update(archive).digest('hex');
  // The library's published descriptor was computed from the archive supplying its SKILL.md.
  if (digest !== entry.packageSha256 || digest !== expectedDigest)
    throw new WorkbenchProblem(409, '技能版本校验已变化，请重新载入。');
  return {
    id: entry.id,
    title: entry.title,
    version: entry.version,
    versionLabel: entry.versionLabel,
    archive,
    digest,
    markdown: entry.text,
  };
}
