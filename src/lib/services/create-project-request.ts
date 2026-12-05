import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { requireAction } from '@/lib/auth/action';
import { writeAuthAuditEvent } from '@/lib/auth/audit';
import { AuthorizationError } from '@/lib/auth/authorization';
import { authErrorResponse } from '@/lib/auth/http';
import { DEFAULT_DATA_AGENT_PROFILE_ID } from '@/lib/config/data-agent';
import { PRODUCT_CLI_ID } from '@/lib/constants/cli';
import { normalizePiAgentModelId } from '@/lib/constants/models';
import { quotaErrorResponse, releaseQuotaReservation, reserveQuota, settleQuotaReservation } from '@/lib/quota';
import { serializeProject } from '@/lib/serializers/project';
import { createProject } from '@/lib/services/project';
import { createErrorResponse, createSuccessResponse, handleApiError } from '@/lib/utils/api-response';
import type { CreateProjectInput } from '@/types/backend';

const createProjectRequestSchema = z.object({
  projectId: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/),
  name: z.string().trim().min(1).max(120),
  initialPrompt: z.string().trim().max(200_000).optional(),
  selectedModel: z.string().trim().min(1).max(256).optional(),
  description: z.string().trim().max(20_000).nullable().optional(),
  capabilityId: z.string().trim().min(1).max(128).optional(),
  capabilitySelectionSource: z.enum(['manual', 'default', 'inferred']).optional(),
  agentProfileId: z.string().trim().regex(/^[a-z][a-z0-9._-]{1,127}$/).optional(),
}).strict();

export async function createProjectResponse(request: Request) {
  let quotaReservationId: string | null = null;
  let projectCreated = false;
  try {
    const actionContext = await requireAction({
      headers: request.headers,
      action: 'project.create',
    });
    const session = actionContext.session;
    const rawBody = await request.json().catch(() => null);
    const parsed = createProjectRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return createErrorResponse(
        'INVALID_PROJECT_REQUEST',
        '项目创建请求必须使用当前 camelCase 合同。',
        400,
      );
    }
    const body = parsed.data;
    const input: CreateProjectInput = {
      project_id: body.projectId,
      name: body.name,
      initialPrompt: body.initialPrompt ?? '',
      preferredCli: PRODUCT_CLI_ID,
      selectedModel: normalizePiAgentModelId(body.selectedModel),
      description: body.description ?? undefined,
      capabilityId: body.capabilityId,
      capabilitySelectionSource: body.capabilitySelectionSource,
      agentProfileId: body.agentProfileId ?? DEFAULT_DATA_AGENT_PROFILE_ID,
    };

    if (session) {
      const suppliedOperationKey = request.headers.get('idempotency-key')?.trim() ?? '';
      const operationKey = /^[A-Za-z0-9._:-]{1,120}$/.test(suppliedOperationKey)
        ? suppliedOperationKey
        : randomUUID();
      const quota = await reserveQuota({
        actorUserId: session.user.id,
        metric: 'projects.owned',
        quantity: 1,
        idempotencyKey: `project-create:${session.user.id}:${operationKey}`,
        reservationTtlSeconds: 3_600,
      });
      if (
        !quota.reservation ||
        quota.reservation.status !== 'active' ||
        quota.reservation.idempotent
      ) {
        return createErrorResponse(
          'PROJECT_CREATE_OPERATION_ALREADY_USED',
          '该项目创建操作正在执行或已经结束；请读取原操作结果，重新创建时使用新的幂等键。',
          409,
        );
      }
      quotaReservationId = quota.reservation.id;
    }

    const project = await createProject(
      input,
      session ? { ownerId: session.user.id } : undefined,
    );
    projectCreated = true;
    if (quotaReservationId) {
      try {
        await settleQuotaReservation({
          reservationId: quotaReservationId,
          actualQuantity: 1,
          sourceType: 'project',
          sourceId: project.id,
          usageEventIdempotencyKey: `project:${project.id}:${project.createdAt.getTime()}:owned`,
        });
      } catch (quotaError) {
        // Project creation is already committed. Keep the user-visible result
        // successful and leave an idempotent reservation for reconciliation.
        console.error('[Quota] Failed to settle project ownership usage:', quotaError);
      }
    }
    if (session) {
      void writeAuthAuditEvent({
        actorUserId: session.user.id,
        eventType: 'project.created',
        targetType: 'project',
        targetId: project.id,
        outcome: 'success',
        headers: request.headers,
      });
    }
    return createSuccessResponse(serializeProject(project), 201);
  } catch (error) {
    if (quotaReservationId && !projectCreated) {
      await releaseQuotaReservation({ reservationId: quotaReservationId }).catch((releaseError) => {
        console.error('[Quota] Failed to release project creation reservation:', releaseError);
      });
    }
    const quotaResponse = quotaErrorResponse(error);
    if (quotaResponse) return quotaResponse;
    if (error instanceof AuthorizationError) return authErrorResponse(error);
    return handleApiError(error, 'API', 'Failed to create project');
  }
}
