import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PrismaClient } from '@prisma/client';
import { hashAuthPassword } from '../../../src/lib/auth/password';

async function main() {
  const fixture = JSON.parse(await readFile('../fixture.json', 'utf8'));
  assert.equal(new URL(fixture.databaseUrl).hostname, '127.0.0.1');
  assert.match(new URL(fixture.databaseUrl).pathname, /^\/qa125_[a-f0-9]+$/);
  assert.equal(process.env.DATABASE_URL, fixture.databaseUrl);
  const db = new PrismaClient({ datasourceUrl: fixture.databaseUrl });
  try {
    for (const person of fixture.users) {
      const profile = await db.permissionProfile.findUniqueOrThrow({ where: { key: person.profile } });
      await db.authUser.create({ data: {
        id: person.id, name: person.name, email: person.email, emailVerified: true, role: 'member',
        permissionProfileId: profile.id, accounts: { create: {
          id: person.id, accountId: person.id, providerId: 'credential', password: await hashAuthPassword(person.password),
        } },
      } });
    }
    const [owner] = fixture.users;
    await db.userPermissionOverride.create({ data: { userId: owner.id, permissionKey: 'workbench.deliver', effect: 'allow' } });
    await db.project.create({ data: { id: fixture.workspace, name: '门店运营验收', ownerId: owner.id,
      memberships: { create: [{ userId: owner.id, role: 'owner' }] } } });
  } finally { await db.$disconnect(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
