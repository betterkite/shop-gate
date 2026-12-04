import { createHash } from 'node:crypto';
import { z } from 'zod';
import { prisma } from '@/lib/db/client';
import { assertManagedWorkspaceExists } from '@/lib/data-agent/workspace-path';
import { isSensitiveProjectPath, readProjectFileContent } from '@/lib/services/file-browser';
import { hashPiAgentProvenance } from '@/lib/services/pi-agent-provenance';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { allowed, projectAccess, unavailable } from './access';

export const digest = (data: string | Uint8Array) => 'sha256:' + createHash('sha256').update(data).digest('hex');
const sha = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const artifact = z.object({
  path: z.string(),
  role: z.literal('subject'),
  bytes: z.number().int().nonnegative(),
  sha256: sha,
});
const acceptedPayload = z.object({
  schemaVersion: z.literal(1),
  missionId: z.string(),
  generationId: z.string(),
  projectId: z.string(),
  requestId: z.string(),
  candidateVersion: z.number().int().positive(),
  missionSpecSha256: sha,
  artifacts: z.object({
    subjectManifestSha256: sha,
    items: z.array(artifact).max(4096),
    issues: z.array(z.never()).length(0),
  }),
  decision: z.object({ verdict: z.literal('accepted') }),
  validation: z.object({ runId: z.string().nullable() }),
  preview: z.object({
    url: z.string(),
    port: z.number().int().positive(),
    httpStatus: z.literal(200),
    responseSha256: sha,
  }),
});
export function displayable(path: string) {
  if (
    path.length > 320 ||
    isSensitiveProjectPath(path) ||
    path.split('/').some((s) => !s || s.startsWith('.') || /[\\:\u0000-\u001f]/u.test(s))
  )
    return false;
  return (
    /^(?:data_file\/final|public\/reports)\/.+\.(?:json|csv|txt|md|html)$/i.test(path) ||
    ['app/page.tsx', 'app/layout.tsx', 'app/globals.css'].includes(path)
  );
}
const missionSelect = {
  id: true,
  projectId: true,
  requestId: true,
  generationId: true,
  candidateVersion: true,
  specHash: true,
  acceptedReceiptId: true,
  acceptedReceipt: {
    select: {
      id: true,
      missionId: true,
      candidateVersion: true,
      receiptType: true,
      verdict: true,
      receiptHash: true,
      subjectHash: true,
      payload: true,
      createdAt: true,
    },
  },
} as const;
async function revision(project: string, receipt: string) {
  const mission = await prisma.agentMission.findFirst({
    where: {
      projectId: project,
      status: 'completed',
      request: { projectId: project, status: 'completed' },
      acceptedReceiptId: receipt,
    },
    select: missionSelect,
  });
  const r = mission?.acceptedReceipt;
  if (
    !mission ||
    !r ||
    r.id !== receipt ||
    r.missionId !== mission.id ||
    r.candidateVersion !== mission.candidateVersion ||
    r.receiptType !== 'acceptance' ||
    r.verdict !== 'accepted' ||
    'sha256:' + hashPiAgentProvenance(r.payload) !== r.receiptHash
  )
    throw unavailable();
  const parsed = acceptedPayload.safeParse(r.payload);
  if (!parsed.success) throw unavailable();
  const p = parsed.data;
  if (
    p.projectId !== project ||
    p.missionId !== mission.id ||
    p.generationId !== mission.generationId ||
    p.requestId !== mission.requestId ||
    p.candidateVersion !== r.candidateVersion ||
    p.missionSpecSha256 !== mission.specHash ||
    (p.validation.runId !== null && p.validation.runId !== mission.requestId) ||
    p.artifacts.subjectManifestSha256 !== r.subjectHash ||
    'sha256:' + hashPiAgentProvenance(p.artifacts.items) !== r.subjectHash
  )
    throw unavailable();
  return {
    receiptId: r.id,
    hash: r.receiptHash,
    acceptedAt: r.createdAt.toISOString(),
    requestId: mission.requestId,
    generation: mission.generationId,
    version: r.candidateVersion,
    preview: p.preview,
    files: p.artifacts.items.filter((item) => displayable(item.path)),
  };
}
export async function selectedRevision(headers: Headers, ws: string, id: string, receipt: string) {
  const { project } = await projectAccess(headers, ws, id);
  if (!(await allowed(headers, 'project.source.read', id))) throw unavailable();
  return { project, rev: await revision(id, receipt) };
}
export function archivedPreviewIndex(rev: Awaited<ReturnType<typeof revision>>) {
  return rev.files.findIndex(
    (file) =>
      /\.html$/i.test(file.path) && file.bytes <= 500000 && file.sha256 === rev.preview.responseSha256,
  );
}
export async function projectResults(headers: Headers, ws: string, id: string, page: number, receipt?: string) {
  const { project } = await projectAccess(headers, ws, id);
  const [canRead, request] = await Promise.all([
    allowed(headers, 'project.source.read', id),
    prisma.userRequest.findFirst({
      where: { projectId: id },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, status: true, createdAt: true, agentMission: { select: { status: true } } },
    }),
  ]);
  const missions = canRead
    ? await prisma.agentMission.findMany({
        where: {
          projectId: id,
          status: 'completed',
          request: { status: 'completed', projectId: id },
          acceptedReceipt: { receiptType: 'acceptance', verdict: 'accepted' },
        },
        select: { acceptedReceiptId: true, generationId: true, candidateVersion: true, completedAt: true },
        orderBy: [{ completedAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * 12,
        take: 13,
      })
    : [];
  if (receipt && !canRead) throw unavailable();
  const selected = receipt ?? missions[0]?.acceptedReceiptId;
  const rev = selected ? await revision(id, selected) : null;
  return {
    name: project.name,
    status: project.status,
    latest: request,
    canRead,
    more: missions.length > 12,
    revisions: missions.slice(0, 12),
    result: rev && {
      receiptId: rev.receiptId,
      hash: rev.hash,
      requestId: rev.requestId,
      generation: rev.generation,
      version: rev.version,
      acceptedAt: rev.acceptedAt,
      files: rev.files,
      previewAvailable:
        archivedPreviewIndex(rev) >= 0 ||
        (request?.id === rev.requestId &&
          request.status === 'completed' &&
          Boolean(project.previewUrl) &&
          project.previewPort === rev.preview.port &&
          project.previewUrl === rev.preview.url),
    },
  };
}
export async function readArtifact(headers: Headers, ws: string, id: string, receipt: string, index: number) {
  const { project, rev } = await selectedRevision(headers, ws, id, receipt);
  const file = rev.files[index];
  if (!file) throw unavailable();
  if (file.bytes > 500000) throw new WorkbenchProblem(413, '此文件较大，请通过项目成果归档查看当前文件。');
  let content: string;
  try {
    await assertManagedWorkspaceExists(id, project.repoPath);
    content = (await readProjectFileContent(id, file.path)).content;
  } catch {
    throw unavailable();
  }
  if (Buffer.byteLength(content) !== file.bytes || digest(content) !== file.sha256) {
    throw new WorkbenchProblem(409, '当前工作区文件已变化，无法还原此验收版本的正文。');
  }
  await selectedRevision(headers, ws, id, receipt);
  return { path: file.path, sha256: file.sha256, content };
}
