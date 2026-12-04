import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACCESS_CONTROL_CATALOG, type PermissionAction } from '@/lib/auth/permissions';
import { recheckWorkbenchActor, requireWorkbenchAccess, type WorkbenchMode } from './access';

// Keep requireAction, the Prisma policy repository, the catalog evaluator and both
// workbench entry points real. Only replace the session provider, config and data.
const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  config: vi.fn(),
  account: vi.fn(),
  profile: vi.fn(),
  project: vi.fn(),
  session: vi.fn(),
}));
vi.mock('@/lib/auth/access', () => ({ getAuthSession: mocks.auth }));
vi.mock('@/lib/config/auth', () => ({ getProjectAuthConfig: mocks.config }));
vi.mock('@/lib/db/client', () => ({
  prisma: {
    authUser: { findUnique: mocks.account },
    authSession: { findFirst: mocks.session, findUnique: mocks.session },
    permissionProfile: { findFirst: mocks.profile },
    project: { findUnique: mocks.project },
  },
}));

const headers = new Headers({ 'x-test-request': 'workbench-access' });
const now = new Date('2026-12-04T04:00:00Z');
const actor = 'member';
const personal = 'account:' + actor;
const shared = 'team';
function member() {
  return {
    id: actor,
    role: 'member',
    banned: false,
    banExpires: null as Date | null,
    mustChangePassword: false,
    passwordChangedAt: null as Date | null,
  };
}
function activeSession() {
  return {
    id: 'session',
    userId: actor,
    impersonatedBy: null as string | null,
    createdAt: new Date(now.getTime() - 60_000),
    expiresAt: new Date(now.getTime() + 60_000),
  };
}
let user: ReturnType<typeof member> | null;
let session: ReturnType<typeof activeSession> | null;
let ownerId: string;
let membership: 'owner' | 'editor' | 'viewer' | null;
let overrides: { permissionKey: PermissionAction; effect: 'allow' | 'deny' }[];
let profile: 'member-default' | 'read-only';

function select(row: Record<string, unknown>, fields?: Record<string, unknown>) {
  return fields ? Object.fromEntries(Object.keys(fields).map(key => [key, row[key]])) : row;
}
function signIn() {
  // Cookie values can lag account state. Live row checks must use the new values.
  mocks.auth.mockResolvedValue({ user: { ...user }, session: { ...session } });
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  user = member();
  session = activeSession();
  ownerId = 'other-owner';
  membership = 'editor';
  overrides = [];
  profile = 'member-default';
  signIn();
  mocks.config.mockReturnValue({ enabled: true });
  mocks.account.mockImplementation(async ({ where, select: fields }) => {
    if (!user || user.id !== where.id) return null;
    return select({ ...user, permissionProfile: null, permissionOverrides: overrides }, fields);
  });
  mocks.profile.mockImplementation(async () => ({
    key: profile,
    isDefault: true,
    name: profile,
    grants: ACCESS_CONTROL_CATALOG.profiles[profile].allow.map(permissionKey => ({
      permissionKey,
      effect: 'allow',
    })),
  }));
  mocks.project.mockImplementation(async ({ where, select: fields }) => {
    if (where.id === 'another-team') return { ownerId: 'other-owner', memberships: [] };
    if (where.id !== shared) return null;
    const all = [
      { userId: 'other-member', role: 'owner' },
      ...(membership ? [{ userId: actor, role: membership }] : []),
    ];
    const forUser = fields.memberships?.where?.userId;
    return { ownerId, memberships: all.filter(row => !forUser || row.userId === forUser) };
  });
  mocks.session.mockImplementation(async ({ where, select: fields }) => {
    if (
      !session ||
      (where.id !== undefined && where.id !== session.id) ||
      (where.userId !== undefined && where.userId !== session.userId) ||
      ('impersonatedBy' in where && where.impersonatedBy !== session.impersonatedBy) ||
      (where.expiresAt?.gt && session.expiresAt <= where.expiresAt.gt)
    )
      return null;
    return select({ ...session, user }, fields);
  });
});
afterEach(() => vi.useRealTimers());

const access = (workspaceId: string | undefined, mode: WorkbenchMode) =>
  requireWorkbenchAccess(headers, workspaceId, mode);
const scheduled = (mode: WorkbenchMode) => recheckWorkbenchActor(shared, actor, mode);

describe('personal workbench access', () => {
  it.each(['read', 'edit', 'run'] as const)(
    'resolves the signed-in personal workspace for %s',
    async mode => {
      expect(await access(undefined, mode)).toEqual({
        workspaceId: personal,
        actorId: actor,
        sessionId: 'session',
      });
      expect(mocks.auth).toHaveBeenCalledWith(headers);
      expect(mocks.project).not.toHaveBeenCalled();
    },
  );
  it('applies the account profile, explicit delivery grant and explicit denies even to the personal owner', async () => {
    await expect(access(personal, 'deliver')).rejects.toMatchObject({ status: 403 });
    overrides.push({ permissionKey: 'workbench.deliver', effect: 'allow' });
    await expect(access(personal, 'deliver')).resolves.toMatchObject({ workspaceId: personal });
    profile = 'read-only';
    await expect(access(personal, 'edit')).rejects.toMatchObject({ status: 403 });
    overrides.push({ permissionKey: 'workbench.read', effect: 'deny' });
    await expect(recheckWorkbenchActor(personal, actor, 'deliver')).rejects.toMatchObject({ status: 403 });
  });
  it.each(['member', 'admin'])('conceals another personal workspace from a %s', async role => {
    user!.role = role;
    signIn();
    await expect(access('account:someone-else', 'read')).rejects.toMatchObject({ status: 404 });
    await expect(recheckWorkbenchActor('account:someone-else', actor, 'run')).rejects.toMatchObject({
      status: 404,
    });
    expect(mocks.project).not.toHaveBeenCalled();
  });
  it.each(['', 'invalid/id', 'x'.repeat(121)])('rejects invalid explicitly requested scopes', async scope => {
    await expect(access(scope, 'read')).rejects.toMatchObject({ status: 400 });
    expect(mocks.project).not.toHaveBeenCalled();
  });
});

describe('shared workbench authorization', () => {
  it.each([
    ['project owner', actor, null, true],
    ['membership owner', 'other', 'owner', true],
    ['editor', 'other', 'editor', true],
    ['viewer', 'other', 'viewer', false],
  ] as const)(
    'intersects account capabilities with %s rights on the selected project',
    async (_label, owner, role, write) => {
      ownerId = owner;
      membership = role;
      overrides.push({ permissionKey: 'workbench.deliver', effect: 'allow' });
      for (const mode of ['read', 'edit', 'run', 'deliver'] as const) {
        if (write || mode === 'read') {
          await expect(access(shared, mode)).resolves.toEqual({
            workspaceId: shared,
            actorId: actor,
            sessionId: 'session',
          });
        } else {
          await expect(access(shared, mode)).rejects.toMatchObject({ status: 403 });
        }
      }
      await expect(access('another-team', 'read')).rejects.toMatchObject({ status: 404 });
      await expect(recheckWorkbenchActor('another-team', actor, 'run')).rejects.toMatchObject({ status: 404 });
    },
  );
  it('requires membership despite account grants or other people’s memberships', async () => {
    membership = null;
    await expect(access(shared, 'read')).rejects.toMatchObject({ status: 404 });
    await expect(scheduled('run')).rejects.toMatchObject({ status: 404 });
  });
  it('authorizes a live administrator independently of member profile storage', async () => {
    user!.role = 'admin';
    signIn();
    mocks.profile.mockRejectedValue(new Error('Member profile store unavailable'));
    await expect(access(shared, 'edit')).resolves.toMatchObject({ actorId: actor, workspaceId: shared });
  });
  it('allows the live administrator on existing shared projects and conceals a missing project', async () => {
    membership = null;
    user!.role = 'admin';
    signIn();
    for (const mode of ['read', 'edit', 'run', 'deliver'] as const) {
      await expect(access(shared, mode)).resolves.toMatchObject({ workspaceId: shared });
    }
    await expect(access('missing-project', 'edit')).rejects.toMatchObject({ status: 404 });
    user!.role = 'member';
    await expect(access(shared, 'run')).rejects.toMatchObject({ status: 404 });
  });
});

describe('session and current account checks', () => {
  it('requires a signed-in user even when local development grants system-admin capabilities', async () => {
    mocks.auth.mockResolvedValue(null);
    await expect(access(personal, 'read')).rejects.toMatchObject({ status: 401 });
    mocks.config.mockReturnValue({ enabled: false });
    await expect(access(personal, 'read')).rejects.toMatchObject({ status: 401 });
    expect(mocks.session).not.toHaveBeenCalled();
  });
  it.each(['revoked', 'wrong actor', 'different session', 'impersonation', 'expired', 'expiring now'])(
    'rejects a %s session',
    async state => {
      if (state === 'revoked') session = null;
      if (state === 'wrong actor') session!.userId = 'other';
      if (state === 'different session') session!.id = 'another-session';
      if (state === 'impersonation') session!.impersonatedBy = 'admin';
      if (state === 'expired') session!.expiresAt = new Date(now.getTime() - 1);
      if (state === 'expiring now') session!.expiresAt = now;
      await expect(access(personal, 'run')).rejects.toMatchObject({ status: 401 });
    },
  );
  it.each(['deleted', 'must change password', 'indefinite ban', 'active timed ban'])(
    'rechecks a %s account for HTTP and jobs',
    async state => {
      if (state === 'deleted') user = null;
      if (state === 'must change password') user!.mustChangePassword = true;
      if (state.includes('ban')) user!.banned = true;
      if (state === 'active timed ban') user!.banExpires = new Date(now.getTime() + 1000);
      await expect(access(personal, 'run')).rejects.toMatchObject({ status: 403 });
      await expect(scheduled('run')).rejects.toMatchObject({ status: 403 });
    },
  );
  it('returns the account password-change requirement for a current browser session', async () => {
    user!.mustChangePassword = true;
    signIn();
    await expect(access(shared, 'run')).rejects.toMatchObject({
      status: 428,
      code: 'PASSWORD_CHANGE_REQUIRED',
    });
  });
  it('allows a completed timed ban', async () => {
    user!.banned = true;
    user!.banExpires = new Date(now.getTime() - 1);
    await expect(access(personal, 'read')).resolves.toMatchObject({ actorId: actor });
  });
  it('requires the session to remain active through the final policy read', async () => {
    const expiresAt = session!.expiresAt;
    const readProject = mocks.project.getMockImplementation()!;
    mocks.project.mockImplementationOnce(async args => {
      vi.setSystemTime(new Date(expiresAt.getTime() + 1));
      return readProject(args);
    });
    await expect(access(shared, 'run')).rejects.toMatchObject({ status: 401 });
  });
});

describe('scheduled actor recheck', () => {
  it('reads live actor, membership and account policy on each execution without a browser session', async () => {
    mocks.auth.mockResolvedValue(null);
    session = null;
    await expect(scheduled('run')).resolves.toBeUndefined();
    membership = 'viewer';
    await expect(scheduled('run')).rejects.toMatchObject({ status: 403 });
    await expect(scheduled('read')).resolves.toBeUndefined();
    membership = null;
    await expect(scheduled('read')).rejects.toMatchObject({ status: 404 });
    expect(mocks.auth).not.toHaveBeenCalled();
    expect(mocks.session).not.toHaveBeenCalled();
  });
  it.each([
    ['read', 'project.read'],
    ['edit', 'project.update'],
    ['run', 'agent.run'],
    ['deliver', 'project.update'],
    ['run', 'workbench.read'],
    ['run', 'workbench.run'],
  ] as const)('denies scheduled %s after withdrawal of %s', async (mode, permissionKey) => {
    overrides.push({ permissionKey: 'workbench.deliver', effect: 'allow' });
    await expect(scheduled(mode)).resolves.toBeUndefined();
    overrides.push({ permissionKey, effect: 'deny' });
    await expect(scheduled(mode)).rejects.toMatchObject({ status: 403 });
  });
  it('rejects unknown worker modes', async () => {
    await expect(scheduled('unknown' as WorkbenchMode)).rejects.toMatchObject({ status: 403 });
  });
});
