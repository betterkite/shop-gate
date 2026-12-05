import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ authorize: vi.fn() }));
vi.mock('./authorization', () => ({ recheckBiAgentSession: mocks.authorize }));
import { readBiAgentLedger, resolveBiAgentPage } from './ledger';
import { biAgentPageScopeSchema } from './contracts';
const authority = { actorId: 'member', sessionId: 'actual-private-session', workspaceId: 'account:member' };
const payload = (change = {}) => ({ success: true, data: { workspace_id: authority.workspaceId,
  dataset_id: 'official', version: 2, accounting_revision: 2, applied_filters: {},
  range: { start: '2026-09-01', end: '2026-09-30', refund_basis: 'payment' }, ...change } });
const fetchMock = vi.fn();
describe('BI assistant scoped ledger connection', () => {
  beforeEach(() => {
    vi.stubEnv('SHOPGATE_COMMERCE_API_URL', 'http://127.0.0.1:9876');
    vi.stubEnv('SHOPGATE_BI_SERVICE_SECRET', 'owned-ledger-signing-only-test-secret');
    vi.stubGlobal('fetch', fetchMock);
    mocks.authorize.mockReset().mockResolvedValue(authority);
    fetchMock.mockReset().mockImplementation(async () => Response.json(payload()));
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  it('resolves dates from the same ledger and signs only read capability without a cookie/session', async () => {
    const result = await resolveBiAgentPage(authority, 'official', 2, biAgentPageScopeSchema.parse({ module: 'overview' }));
    expect(result).toMatchObject({ start: '2026-09-01', end: '2026-09-30' });
    const [url, options] = fetchMock.mock.calls[0];
    expect(url.toString()).toBe('http://127.0.0.1:9876/api/v1/bi/query');
    const claims = JSON.parse(Buffer.from(options.headers.authorization.slice(7).split('.')[0], 'base64url').toString());
    expect(claims).toMatchObject({ aud: 'shopgate-bi-v1', actor_id: 'member', version: 2, capabilities: ['ledger.read'] });
    expect(JSON.stringify(options)).not.toContain(authority.sessionId);
    expect(JSON.parse(options.body)).toMatchObject({ dimension: 'overall', page_size: 20 });
    expect(mocks.authorize).toHaveBeenCalledTimes(2);
  });
  it.each([{ workspace_id: 'account:other' }, { dataset_id: 'other' }, { version: 3 }, { accounting_revision: 1 }])
    ('rejects scope/version substitution %o', async (change) => {
      fetchMock.mockResolvedValue(Response.json(payload(change)));
      await expect(readBiAgentLedger(authority, 'official', 2, {})).rejects.toThrow('different scope or version');
    });
  it.each([
    { applied_filters: undefined }, { applied_filters: {} },
    { applied_filters: { store_ids: ['other'] } }, { applied_filters: { store_ids: ['north'], search: '袜子' } },
    { applied_filters: { store_ids: ['north'] }, range: { start: '2026-08-01', end: '2026-09-30', refund_basis: 'payment' } },
  ])('rejects a substituted or unconfirmed selection before saving the question', async (change) => {
    fetchMock.mockResolvedValue(Response.json(payload(change)));
    const page = biAgentPageScopeSchema.parse({ module: 'stores', store_ids: ['north'], start: '2026-09-01' });
    await expect(resolveBiAgentPage(authority, 'official', 2, page)).rejects.toMatchObject({ code: 'BI_AGENT_CONFLICT' });
  });
  it('accepts the same stores independently of order and only resolves unspecified dates', async () => {
    fetchMock.mockResolvedValue(Response.json(payload({ applied_filters: { store_ids: ['south', 'north'] } })));
    const page = biAgentPageScopeSchema.parse({ module: 'stores', store_ids: ['north', 'south'], end: '2026-09-30', refund_search: '' });
    expect(await resolveBiAgentPage(authority, 'official', 2, page)).toMatchObject({
      store_ids: ['north', 'south'], start: '2026-09-01', end: '2026-09-30' });
  });
  it('binds report evidence to the report type and its search', async () => {
    const query = { dimension: 'current_report', report: { report_type: 'orders', search: '杭州' } };
    for (const change of [{ report_type: 'refunds', report_search: '杭州' }, { report_type: 'orders', report_search: '' }]) {
      fetchMock.mockResolvedValue(Response.json(payload(change)));
      await expect(readBiAgentLedger(authority, 'official', 2, query)).rejects.toThrow('所选报表');
    }
    fetchMock.mockResolvedValue(Response.json(payload({ report_type: 'orders', report_search: '杭州' })));
    expect(await readBiAgentLedger(authority, 'official', 2, query)).toMatchObject({ filters_verified: true });
  });
  it('requires the returned unit price to match the hypothetical price exactly', async () => {
    const query = { dimension: 'cost_scenario', metrics: ['net_sales'], sku_ids: ['sku'], hypothetical_unit_cost_cny: '3.1' };
    const simulation = { applied_filters: { sku_ids: ['sku'] }, sku_id: 'sku', before: {}, after: {}, unit: '件' };
    fetchMock.mockResolvedValue(Response.json(payload({ ...simulation, unit_cost_cny: '3.0100' })));
    await expect(readBiAgentLedger(authority, 'official', 2, query)).rejects.toThrow('试算范围');
    fetchMock.mockResolvedValue(Response.json(payload({ ...simulation, unit_cost_cny: '3.1000' })));
    expect(await readBiAgentLedger(authority, 'official', 2, query)).toMatchObject({ filters_verified: true });
  });
  it('rejects access revoked while a query was in flight', async () => {
    mocks.authorize.mockResolvedValueOnce(authority).mockRejectedValueOnce(new Error('revoked'));
    await expect(readBiAgentLedger(authority, 'official', 2, {})).rejects.toThrow('revoked');
  });
  it('preserves unknown dates for an empty dataset rather than inventing a period', async () => {
    fetchMock.mockResolvedValue(Response.json(payload({ range: { start: null, end: null, refund_basis: 'payment' } })));
    expect(await resolveBiAgentPage(authority, 'official', 2, biAgentPageScopeSchema.parse({ module: 'overview' })))
      .toMatchObject({ start: undefined, end: undefined });
  });
  it('maps a stale ledger version to a retryable conflict without exposing upstream text', async () => {
    fetchMock.mockResolvedValue(new Response('private upstream SQL', { status: 409 }));
    await expect(readBiAgentLedger(authority, 'official', 2, {})).rejects.toMatchObject({ code: 'BI_AGENT_CONFLICT', status: 409 });
  });
});

describe('BI ledger cancellation', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  it('does not authorize or fetch an already cancelled request', async () => {
    mocks.authorize.mockReset(); const controller = new AbortController(); controller.abort();
    await expect(readBiAgentLedger(authority, 'official', 2, {}, controller.signal)).rejects.toThrow();
    expect(mocks.authorize).not.toHaveBeenCalled();
  });
  it('aborts the in-flight transport when the owning run is cancelled', async () => {
    vi.stubEnv('SHOPGATE_COMMERCE_API_URL', 'http://127.0.0.1:9876');
    vi.stubEnv('SHOPGATE_BI_SERVICE_SECRET', 'owned-ledger-signing-only-test-secret');
    mocks.authorize.mockReset().mockResolvedValue(authority);
    const controller = new AbortController();
    vi.stubGlobal('fetch', vi.fn(async (_url, options) => {
      const pending = new Promise<Response>((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      });
      controller.abort(); return pending;
    }));
    await expect(readBiAgentLedger(authority, 'official', 2, {}, controller.signal)).rejects.toThrow();
  });
});
