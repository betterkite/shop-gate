import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { archiveLimit, inspectArchive, readArchive } from './archive';
import { fixtureArchive } from './archive.fixture';

const skill = { path: 'demo/SKILL.md', text: 'fixture instructions' };

describe('read-only bounded skill packages', () => {
  it('pins the complete package, loads the main document and two sorted markdown references', async () => {
    const file = fixtureArchive([
      skill,
      ...['z', 'b', 'a'].map((name) => ({ path: 'demo/references/' + name + '.md', text: name })),
      { path: 'demo/scripts/tool.sh', text: 'script must remain inert' },
    ]);
    const entry = await inspectArchive(file);
    expect(entry.digest).toBe(createHash('sha256').update(file).digest('hex'));
    expect(JSON.parse(entry.instructions)).toEqual({
      skill: 'demo',
      instructions: skill.text,
      references: [
        { name: 'references/a.md', text: 'a' },
        { name: 'references/b.md', text: 'b' },
      ],
    });
  });

  it.each([
    '../escape',
    '/etc/file',
    'demo/../outside',
    'demo/./SKILL.md',
    'other/doc',
    'demo//alias',
    'demo/SKILL.md',
    'demo/skill.md',
    'demo/SKILL.md/child',
  ])('rejects unsafe, duplicate or foreign-root entry %s', async (path) => {
    await expect(inspectArchive(fixtureArchive([skill, { path, text: 'bad' }]))).rejects.toMatchObject({
      status: 422,
    });
  });
  it.each(['1', '2'] as const)('rejects link type %s before exposing any content', async (type) => {
    await expect(inspectArchive(fixtureArchive([skill, { path: 'demo/link', type }]))).rejects.toMatchObject({
      status: 422,
    });
  });
  it('rejects malformed UTF-8 instructions and too many entries', async () => {
    await expect(
      inspectArchive(fixtureArchive([{ path: skill.path, bytes: Uint8Array.from([255]) }])),
    ).rejects.toMatchObject({ status: 422 });
    const files = Array.from({ length: 512 }, (_, i) => ({ path: 'demo/data/' + i, text: 'x' }));
    await expect(inspectArchive(fixtureArchive([skill, ...files]))).rejects.toMatchObject({ status: 422 });
  });
  it('bounds the compressed input, decompressed tar and instruction length independently', async () => {
    await expect(inspectArchive(Buffer.alloc(archiveLimit + 1))).rejects.toMatchObject({ status: 422 });
    await expect(
      inspectArchive(fixtureArchive([skill, { path: 'demo/blob', text: 'a'.repeat(13 * 1024 * 1024) }])),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      inspectArchive(fixtureArchive([{ ...skill, text: 'a'.repeat(48 * 1024 + 1) }])),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      readArchive(new Request('http://fixture.invalid', { method: 'POST', body: 'other' })),
    ).rejects.toMatchObject({ status: 422 });
  });
});
