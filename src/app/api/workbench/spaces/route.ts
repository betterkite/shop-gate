import { NextRequest } from 'next/server';
import { z } from 'zod';
import { requireWorkbenchAccess, workbenchError } from '@/lib/workbench/access';
import { isPlatformAdmin } from '@/lib/auth/authorization';
import { prisma } from '@/lib/db/client';

export async function GET(request: NextRequest) {
  try {
    const { actorId } = await requireWorkbenchAccess(request.headers, undefined, 'read');
    const query = z
      .object({
        q: z.string().trim().max(120).default(''),
        selected: z.string().max(120).optional(),
        page: z.coerce.number().int().min(1).max(100000).default(1),
      })
      .parse(Object.fromEntries(request.nextUrl.searchParams));
    const selected = query.selected
      ? await requireWorkbenchAccess(request.headers, query.selected, 'read')
      : null;
    const active =
      selected && !selected.workspaceId.startsWith('account:')
        ? await prisma.project.findUnique({
            where: { id: selected.workspaceId },
            select: { id: true, name: true },
          })
        : null;
    const user = await prisma.authUser.findUniqueOrThrow({ where: { id: actorId }, select: { role: true } });
    const where = {
      ...(!isPlatformAdmin(user) && {
        OR: [{ ownerId: actorId }, { memberships: { some: { userId: actorId } } }],
      }),
      ...(query.q && { name: { contains: query.q, mode: 'insensitive' as const } }),
    };
    const [rows, total] = await prisma.$transaction(
      [
        prisma.project.findMany({
          where,
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
          skip: (query.page - 1) * 20,
          take: 20,
          select: {
            id: true,
            name: true,
            ownerId: true,
            memberships: { where: { userId: actorId }, select: { role: true } },
          },
        }),
        prisma.project.count({ where }),
      ],
      { isolationLevel: 'RepeatableRead' },
    );
    return Response.json(
      {
        active,
        personal: 'account:' + actorId,
        total,
        rows: rows.map((row) => ({
          id: row.id,
          name: row.name,
          role: isPlatformAdmin(user) || row.ownerId === actorId ? 'owner' : row.memberships[0]?.role,
        })),
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    return workbenchError(error);
  }
}
