import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isInboundCallbackRequest } from '../inbound/callback-path';
import {
  authorizeFlowServiceRequest,
  flowServiceJobsPath,
  flowServiceRoute,
  issueFlowJobTokens,
} from './service-auth';

const origin = 'http://fixture.invalid';
const req = (path: string, method: string, token: string) =>
  new Request(origin + path, { method, headers: { Authorization: 'Bearer ' + token } });
function service() {
  const secret = randomBytes(32).toString('base64url');
  const row = {
    id: 'inventory',
    workspaceId: 'team',
    actorId: 'mei',
    flowId: randomUUID(),
    version: 1,
    submitSha256: createHash('sha256').update(secret).digest('hex'),
    canvas: { sessionId: randomUUID(), imageIds: [] },
  };
  vi.stubEnv('SHOPGATE_FLOW_JOB_SERVICES', JSON.stringify([row]));
  vi.stubEnv('SHOPGATE_FLOW_JOB_SIGNING_KEY', randomBytes(32).toString('hex'));
  return { row, token: 'sgfs.inventory.' + secret };
}
afterEach(() => vi.unstubAllEnvs());

describe('headless flow credential boundary', () => {
  it('requires an enabled binding, a separate signing key, and exact service paths independent of callbacks', () => {
    const { token, row } = service();
    const call = req(flowServiceJobsPath, 'POST', token);
    expect(authorizeFlowServiceRequest(call).grant).toMatchObject({
      workspaceId: 'team',
      actorId: 'mei',
      flowId: row.flowId,
      version: 1,
    });
    expect(flowServiceRoute('/api/workbench/inbound/callback/' + randomUUID())).toBeNull();
    expect(isInboundCallbackRequest(flowServiceJobsPath, 'POST')).toBe(false);
    expect(flowServiceRoute(flowServiceJobsPath + '/extra')).toBeNull();
    for (const other of [
      req(flowServiceJobsPath, 'GET', token),
      req(flowServiceJobsPath + '?workspace_id=other', 'POST', token),
      req(flowServiceJobsPath, 'POST', token + 'x'),
    ])
      expect(() => authorizeFlowServiceRequest(other)).toThrow();
    for (const header of ['cookie', 'origin', 'sec-fetch-site']) {
      const browser = new Request(call);
      browser.headers.set(header, 'fixture');
      expect(() => authorizeFlowServiceRequest(browser)).toThrow();
    }
    vi.stubEnv('SHOPGATE_FLOW_JOB_SIGNING_KEY', '');
    expect(() => authorizeFlowServiceRequest(call)).toThrow();
    vi.stubEnv('SHOPGATE_FLOW_JOB_SERVICES', '');
    expect(() => authorizeFlowServiceRequest(call)).toThrow();
  });

  it('pins each short-lived token to its grant, job, method and purpose', () => {
    const { token, row } = service();
    const { grant } = authorizeFlowServiceRequest(req(flowServiceJobsPath, 'POST', token));
    const id = randomUUID(),
      path = flowServiceJobsPath + '/' + id;
    const now = 1_800_000_000;
    const { readToken, receiptToken } = issueFlowJobTokens(grant, id, now);
    expect(authorizeFlowServiceRequest(req(path, 'GET', readToken), now).route.action).toBe('read');
    expect(authorizeFlowServiceRequest(req(path + '/receipt', 'POST', receiptToken!), now).route.action).toBe(
      'receipt',
    );
    for (const denied of [
      req(path, 'GET', token),
      req(path, 'GET', receiptToken!),
      req(path + '/receipt', 'POST', readToken),
      req(flowServiceJobsPath, 'POST', readToken),
      req(flowServiceJobsPath + '/' + randomUUID(), 'GET', readToken),
    ]) {
      expect(() => authorizeFlowServiceRequest(denied, now)).toThrow();
    }
    expect(() => authorizeFlowServiceRequest(req(path, 'GET', readToken), now + 900)).toThrow();
    vi.stubEnv('SHOPGATE_FLOW_JOB_SERVICES', JSON.stringify([{ ...row, actorId: 'lin' }]));
    expect(() => authorizeFlowServiceRequest(req(path, 'GET', readToken), now)).toThrow();
  });
});
