import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Parser } from 'tar';
import registry from '../../../../.pi/skills.registry.json';
import changelog from '../../../../.pi/skills.changelog.json';
import lock from '../../../../.pi/skills.lock.json';
import guides from '../../../../.pi/skills/commerce-metrics/assets/ledger-methods.json';
import { operatingMethods } from '@/lib/bi/agent/operating-methods';
import type { LibraryDetail, VersionInfo } from './types';
import { parseVersionLabel } from './validation';

type Shipped = Omit<LibraryDetail, 'versions'> & { release: VersionInfo; keywords: string };
function releaseInfo(title: string, version: string, date: string): VersionInfo {
  return {
    title,
    version: parseVersionLabel(version),
    versionLabel: version,
    author: 'Shop Gate',
    createdAt: date,
    status: 'published',
    reviewer: null,
    reviewedAt: null,
    publisher: 'Shop Gate',
    publishedAt: date,
  };
}
// Parse only SKILL.md from registered release snapshots. No files are extracted or executed.
async function skillMarkdown(skillId: string, version: string, expectedHash?: string) {
  const archive = await readFile(
    path.join(process.cwd(), '.pi/skill-packages/versions', skillId, version + '.tgz'),
  );
  const hash = createHash('sha256').update(archive).digest('hex');
  if (expectedHash && hash !== expectedHash) throw new Error('内置技能快照校验失败。');
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    const parser = new Parser({
      strict: true,
      onReadEntry(entry) {
        if (entry.type === 'File' && entry.path === skillId + '/SKILL.md') {
          entry.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        }
        entry.resume();
      },
    });
    parser.once('end', resolve);
    parser.once('error', reject);
    parser.end(archive);
  });
  if (!chunks.length) throw new Error('内置技能快照缺少 SKILL.md。');
  return { text: Buffer.concat(chunks).toString('utf8'), hash };
}
async function loadCatalog(): Promise<Shipped[]> {
  const skills = await Promise.all(
    registry.coreSkills.flatMap((skill) => {
      const id = skill.id as keyof typeof lock.skills;
      return changelog.skills[id].releases.map(async (info) => {
        const current = info.version === lock.skills[id].version;
        const snapshot = await skillMarkdown(
          skill.id,
          info.version,
          current ? lock.skills[id].packageSha256 : undefined,
        );
        const release = releaseInfo(skill.name, info.version, info.date);
        return {
          id: 'skill-' + skill.id,
          title: skill.name,
          kind: 'skill' as const,
          status: 'published' as const,
          version: release.version,
          versionLabel: info.version,
          filename: null,
          release,
          text: snapshot.text,
          keywords: [skill.id, info.summary, ...info.changes].join(' '),
          source: `.pi/skill-packages/versions/${skill.id}/${info.version}.tgz · SHA-256 ${snapshot.hash}`,
        };
      });
    }),
  );
  const methods = operatingMethods.map((method) => {
    const date = changelog.skills['commerce-metrics'].releases.find(
      (r) => r.version === method.version,
    )!.date;
    const release = releaseInfo(method.title, method.version, date);
    return {
      id: 'method-' + method.module,
      title: method.title,
      kind: 'method' as const,
      status: 'published' as const,
      version: release.version,
      versionLabel: method.version,
      release,
      text: method.guidance,
      keywords: guides[method.module].keywords.join(' '),
      filename: null,
      source: method.uri + ' · SHA-256 ' + method.sourceSha256,
    };
  });
  return [...skills, ...methods].sort((a, b) => b.version - a.version);
}
let catalog: Promise<Shipped[]> | undefined;
export function shippedCatalog() {
  return (catalog ??= loadCatalog().catch((error) => {
    catalog = undefined;
    throw error;
  }));
}
export async function shippedDetail(id: string, version?: number): Promise<LibraryDetail | null> {
  const releases = (await shippedCatalog()).filter((item) => item.id === id);
  const item = version === undefined ? releases[0] : releases.find((r) => r.version === version);
  if (!item) return null;
  const { release: _release, keywords: _keywords, ...entry } = item;
  return { ...entry, versions: releases.map((r) => r.release) };
}
