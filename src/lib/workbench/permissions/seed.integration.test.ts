import { readFile } from 'node:fs/promises';
import { PrismaClient } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { openWorkbenchDatabase } from '../../../../scripts/checks/isolated-postgres.mjs';

describe.skipIf(!process.env.PI_AGENT_TEST_DATABASE_URL)('workbench permission seed on PostgreSQL', () => {
  it('adds only missing built-in capabilities, preserves prior decisions and is idempotent', async () => {
    const fixture = await openWorkbenchDatabase([], { legacy: true });
    const db = new PrismaClient({ datasourceUrl: fixture.url });
    try {
      const expected = {
        'member-default': ['workbench.edit:deny', 'workbench.read:allow', 'workbench.run:allow'],
        'standard-researcher': ['workbench.edit:allow', 'workbench.read:allow', 'workbench.run:allow'],
        'readonly-default': ['workbench.read:allow'],
        'read-only': ['workbench.read:allow'],
        'custom-profile': [],
      };
      for (const key of Object.keys(expected)) {
        await db.permissionProfile.upsert({ where: { key }, update: {}, create: { key, name: key } });
      }
      const member = await db.permissionProfile.findUniqueOrThrow({ where: { key: 'member-default' } });
      await db.permissionProfileGrant.create({ data: {
        profileId: member.id, permissionKey: 'workbench.edit', effect: 'deny',
      } });
      const all = () => db.permissionProfileGrant.findMany({ orderBy: { id: 'asc' } });
      const before = await all();
      const sql = await readFile('prisma/migrations/20261204011100_workbench_builtin_permissions/migration.sql', 'utf8');
      await db.$executeRawUnsafe(sql);
      const seeded = await all();
      expect(seeded).toEqual(expect.arrayContaining(before));
      for (const [key, grants] of Object.entries(expected)) {
        const profile = await db.permissionProfile.findUniqueOrThrow({ where: { key }, select: {
          grants: { where: { permissionKey: { startsWith: 'workbench.' } }, orderBy: { permissionKey: 'asc' } },
        } });
        expect(profile.grants.map(g => g.permissionKey + ':' + g.effect)).toEqual(grants);
      }
      expect(seeded).toHaveLength(before.length + 7);
      await db.$executeRawUnsafe(sql);
      expect(await all()).toEqual(seeded);
    } finally {
      try { await db.$disconnect(); } finally { await fixture.close(); }
    }
  }, 60_000);
});
