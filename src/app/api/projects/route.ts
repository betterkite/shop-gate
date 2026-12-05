/**
 * Projects API Routes
 * GET /api/projects - Get all projects
 * POST /api/projects - Create new project
 */

import { NextRequest } from 'next/server';
import { getAllProjects, getArchiveProjectPage } from '@/lib/services/project';
import { serializeProjects } from '@/lib/serializers/project';
import { createSuccessResponse, createErrorResponse, handleApiError } from '@/lib/utils/api-response';
import { getProjectAuthConfig } from '@/lib/config/auth';
import {
  AuthorizationError,
  requireAuthSession,
  isPlatformAdmin,
} from '@/lib/auth/authorization';
import { PrismaPermissionPolicyRepository } from '@/lib/auth/action';
import { authErrorResponse } from '@/lib/auth/http';
import {
  PermissionDeniedError,
  requirePermissionWithRepository,
} from '@/lib/auth/permissions';
import type { ProjectAuthSession } from '@/lib/auth/server';
import { createProjectResponse } from '@/lib/services/create-project-request';

async function requireProjectListPermission(session: ProjectAuthSession | null): Promise<void> {
  if (!session || isPlatformAdmin(session.user)) return;
  try {
    await requirePermissionWithRepository({
      action: 'project.read',
      actor: { id: session.user.id, platformRole: 'member' },
      // Listing is already constrained to owned/member projects. Viewer is the
      // minimum role and therefore the correct role intersection for a list.
      project: { id: 'project-list', role: 'viewer' },
    }, new PrismaPermissionPolicyRepository());
  } catch (error) {
    if (error instanceof PermissionDeniedError) {
      throw new AuthorizationError(
        'CAPABILITY_DENIED',
        403,
        '当前用户缺少查看项目列表所需的能力权限。',
      );
    }
    throw error;
  }
}

/**
 * GET /api/projects
 * Get all projects list
 */
export async function GET(request: NextRequest) {
  try {
    const session = getProjectAuthConfig().enabled
      ? await requireAuthSession(request.headers)
      : null;
    await requireProjectListPermission(session);
    const access = session ? { userId: session.user.id, isAdmin: isPlatformAdmin(session.user) } : undefined;
    const archivePage = new URL(request.url).searchParams.get('archive_page');
    if (archivePage !== null) {
      if (!/^(?:[1-9]\d{0,5}|1000000)$/.test(archivePage)) return createErrorResponse('INVALID_PAGE', '历史页码无效。', 400);
      return createSuccessResponse(await getArchiveProjectPage(access, Number(archivePage)));
    }
    const projects = await getAllProjects(access);
    return createSuccessResponse(serializeProjects(projects));
  } catch (error) {
    if (error instanceof AuthorizationError) return authErrorResponse(error);
    return handleApiError(error, 'API', 'Failed to fetch projects');
  }
}

/**
 * POST /api/projects
 * Create new project
 */
export function POST(request: NextRequest) {
  return createProjectResponse(request);
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
