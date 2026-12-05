import { WorkbenchProblem, workbenchError } from '@/lib/workbench/access';
import { FlowError } from './design';
import { body } from './http';
import { attachCanvasReceipt, canvasRequest, getJob, jobRequest, submitJob } from './jobs';
import { authorizeFlowServiceRequest, flowServiceJobsPath, issueFlowJobTokens } from './service-auth';
import { requireServiceMember } from './service-member';

const submission = jobRequest.partial({ flowId: true, version: true });
const privateHeaders = { 'Cache-Control': 'private, no-store' };

export async function handleFlowService(request: Request, action: 'submit' | 'read' | 'receipt') {
  let authorized: ReturnType<typeof authorizeFlowServiceRequest>;
  try {
    authorized = authorizeFlowServiceRequest(request);
  } catch {
    return Response.json(
      { error: 'FLOW_SERVICE_DENIED', message: '流程服务授权无效。' },
      { status: 403, headers: privateHeaders },
    );
  }
  const { grant, route } = authorized;
  try {
    if (route.action !== action) throw new FlowError('服务凭据用途不符', 403);
    await requireServiceMember(grant);
    if (route.action === 'submit') {
      const data = submission.parse(await body(request));
      if (
        (data.flowId !== undefined && data.flowId !== grant.flowId) ||
        (data.version !== undefined && data.version !== grant.version)
      ) {
        throw new FlowError('此服务凭据仅允许指定的流程版本', 403);
      }
      const job = await submitJob(
        grant,
        { ...data, flowId: grant.flowId, version: grant.version },
        grant.binding,
      );
      const statusUrl = flowServiceJobsPath + '/' + job.id;
      return Response.json(
        { ...job, statusUrl, ...issueFlowJobTokens(grant, job.id) },
        { status: 202, headers: { ...privateHeaders, Location: statusUrl } },
      );
    }
    const canvas = grant.canvas;
    if (route.action === 'read') {
      const job = await getJob(grant, route.jobId, grant.binding);
      // A member can also seal a receipt in the browser. Share only the canvas and image versions delegated to this service.
      const receipt =
        canvas &&
        job.receipt?.sessionId === canvas.sessionId &&
        job.receipt.images.every((image) => canvas.imageIds.includes(image.planId))
          ? job.receipt
          : null;
      return Response.json({ ...job, receipt }, { headers: privateHeaders });
    }
    const data = canvasRequest.parse(await body(request));
    if (
      !canvas ||
      data.sessionId !== canvas.sessionId ||
      data.imageIds.some((id) => !canvas.imageIds.includes(id))
    ) {
      throw new FlowError('画布会话或图片不在此服务的授权范围内', 403);
    }
    return Response.json(await attachCanvasReceipt(grant, route.jobId, data, grant.binding), {
      headers: privateHeaders,
    });
  } catch (error) {
    return workbenchError(
      error instanceof FlowError ? new WorkbenchProblem(error.status, error.message) : error,
    );
  }
}
