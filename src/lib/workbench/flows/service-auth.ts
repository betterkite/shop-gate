import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

export const flowServiceJobsPath = '/api/workbench/flows/service/jobs';
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const jobPath = new RegExp('^' + flowServiceJobsPath + '/(' + uuid + ')(/receipt)?$');
const serviceId = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
const scopeId = z.string().regex(/^[A-Za-z0-9_.:-]{1,120}$/);
const grantSchema = z.strictObject({
  id: serviceId,
  workspaceId: scopeId.refine((id) => !id.startsWith('account:')),
  actorId: scopeId,
  flowId: z.uuid(),
  version: z.number().int().positive().max(2147483647),
  submitSha256: z.string().regex(/^[0-9a-f]{64}$/),
  canvas: z
    .strictObject({
      sessionId: z.uuid(),
      imageIds: z
        .array(z.uuid())
        .max(4)
        .refine((ids) => new Set(ids).size === ids.length)
        .default([]),
    })
    .optional(),
});
const manifest = z.array(grantSchema).min(1).max(128);
type Binding = z.infer<typeof grantSchema>;
export type ServiceGrant = Omit<Binding, 'submitSha256'> & { binding: string };
type Permission = 'read' | 'receipt';
type Route = { action: 'submit' } | { action: Permission; jobId: string };
const ttlSeconds = 900;
const denied = () => new Error('Invalid flow service authorization');

export function flowServiceRoute(path: string): Route | null {
  if (path === flowServiceJobsPath) return { action: 'submit' };
  const match = jobPath.exec(path);
  return match ? { action: match[2] ? 'receipt' : 'read', jobId: match[1] } : null;
}

function configuration() {
  const raw = process.env.SHOPGATE_FLOW_JOB_SERVICES;
  const key = process.env.SHOPGATE_FLOW_JOB_SIGNING_KEY;
  if (!raw || raw.length > 131072 || !key || !/^[0-9a-f]{64}$/i.test(key)) throw denied();
  const parsed = manifest.safeParse(JSON.parse(raw));
  if (!parsed.success) throw denied();
  const rows = parsed.data;
  if (
    new Set(rows.map((r) => r.id)).size !== rows.length ||
    new Set(rows.map((r) => r.submitSha256)).size !== rows.length
  )
    throw denied();
  return { rows, key: Buffer.from(key, 'hex') };
}

function grantFor(row: Binding): ServiceGrant {
  const { submitSha256, ...scope } = row;
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        row.id,
        row.workspaceId,
        row.actorId,
        row.flowId,
        row.version,
        submitSha256,
        row.canvas?.sessionId,
        row.canvas?.imageIds.slice().sort(),
      ]),
    )
    .digest('hex');
  return { ...scope, binding: row.id + '.' + fingerprint };
}

// The worker uses the persisted binding so disabling or changing an integration
// between HTTP admission and dispatch cannot turn the job into an ordinary user run.
export function currentServiceGrant(binding: string) {
  const row = configuration().rows.find((r) => r.id === binding.split('.')[0]);
  if (!row) throw denied();
  const grant = grantFor(row);
  if (grant.binding !== binding) throw denied();
  return grant;
}

function signature(key: Buffer, grant: ServiceGrant, id: string, permission: Permission, expires: number) {
  return createHmac('sha256', key)
    .update(JSON.stringify(['flow-job-v1', grant.binding, id, permission, expires]))
    .digest('base64url');
}
function equal(a: string, b: string) {
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function issueFlowJobTokens(grant: ServiceGrant, id: string, now = Math.floor(Date.now() / 1000)) {
  const { key } = configuration();
  const expires = now + ttlSeconds;
  const issue = (permission: Permission) =>
    ['sgfj', grant.id, permission, expires, signature(key, grant, id, permission, expires)].join('.');
  return {
    expiresAt: new Date(expires * 1000).toISOString(),
    readToken: issue('read'),
    ...(grant.canvas && { receiptToken: issue('receipt') }),
  };
}

export function authorizeFlowServiceRequest(request: Request, now = Math.floor(Date.now() / 1000)) {
  const url = new URL(request.url);
  const route = flowServiceRoute(url.pathname);
  if (
    !route ||
    url.search ||
    request.method !== (route.action === 'read' ? 'GET' : 'POST') ||
    request.headers.has('cookie') ||
    request.headers.has('origin') ||
    request.headers.has('sec-fetch-site')
  )
    throw denied();
  const bearer = request.headers.get('authorization');
  if (!bearer || bearer.length > 320 || !bearer.startsWith('Bearer ')) throw denied();
  const parts = bearer.slice(7).split('.');
  const { rows, key } = configuration();
  const row = rows.find((r) => r.id === parts[1]);
  if (!row) throw denied();
  const grant = grantFor(row);
  if (route.action === 'submit') {
    if (
      parts.length !== 3 ||
      parts[0] !== 'sgfs' ||
      !/^[A-Za-z0-9_-]{43}$/.test(parts[2]) ||
      !equal(createHash('sha256').update(parts[2]).digest('hex'), row.submitSha256)
    )
      throw denied();
  } else {
    const expires = Number(parts[3]);
    if (
      parts.length !== 5 ||
      parts[0] !== 'sgfj' ||
      parts[2] !== route.action ||
      !/^\d{10}$/.test(parts[3]) ||
      expires <= now ||
      expires > now + ttlSeconds + 30 ||
      (route.action === 'receipt' && !grant.canvas) ||
      !equal(parts[4], signature(key, grant, route.jobId, route.action, expires))
    )
      throw denied();
  }
  return { route, grant };
}
