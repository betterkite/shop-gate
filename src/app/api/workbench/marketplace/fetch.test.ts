import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from './route';
import { requireWorkbenchAccess, recheckWorkbenchActor, WorkbenchProblem } from '@/lib/workbench/access';
import { readConnection } from '@/lib/workbench/connections/runtime';
import { dailyReportConnections } from '@/lib/workbench/connections/store';
import { storeDaily } from '@/lib/workbench/marketplace/store';
import { fetchDaily, fetchLimits } from '@/lib/workbench/marketplace/fetch';

vi.mock('@/lib/workbench/access', async original => ({
  ...(await original<typeof import('@/lib/workbench/access')>()),
  requireWorkbenchAccess: vi.fn(), recheckWorkbenchActor: vi.fn(),
}));
vi.mock('@/lib/workbench/connections/runtime', () => ({ readConnection: vi.fn() }));
vi.mock('@/lib/workbench/connections/store', () => ({ dailyReportConnections: vi.fn() }));
vi.mock('@/lib/workbench/marketplace/store', () => ({ storeDaily: vi.fn(), marketplaceReport: vi.fn() }));

const query = { store: 'SG', site: 'US', day: '2026-11-29' };
const scope = { workspaceId: 'team', actorId: 'mei', sessionId: 'session-test' };
const requestId = randomUUID();
const binding = { id: randomUUID(), name: '授权数据源' };
const product = (i: number) => ({ spu: 'p-' + i, name: 'product', impressions: 20, clicks: 5, orders: 1, units: 1 });
const page = (i: number, extra: object = {}) => ({ ...query, source: 'daily', snapshot: 'r7', products: [product(i)], ...extra });
const signal = () => new AbortController().signal;
function request() {
  return new Request('http://localhost/api/workbench/marketplace?workspace_id=team', {
    method: 'POST', headers: { 'Content-Type':'application/json' },
    body: JSON.stringify({ ...query, action:'fetch', connection:binding.id, requestId, revision:3 }),
  });
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(requireWorkbenchAccess).mockResolvedValue(scope);
  vi.mocked(recheckWorkbenchActor).mockResolvedValue(undefined);
  vi.mocked(dailyReportConnections).mockResolvedValue([binding]);
  vi.mocked(storeDaily).mockImplementation(async (_ws, _actor, file) => ({ revision:4, products:file.products.length }));
});

describe('marketplace fetch with an in-process authorized data source', () => {
  it('keeps the original single-page request, operation key and persisted source', async () => {
    const original = { ...query, source:'daily', products:[] };
    vi.mocked(readConnection).mockResolvedValue({ text:JSON.stringify(original) });
    expect((await POST(request())).status).toBe(200);
    expect(readConnection).toHaveBeenCalledTimes(1);
    expect(readConnection).toHaveBeenCalledWith(expect.objectContaining({
      ...scope, connectionId:binding.id, operationId:requestId, input:JSON.stringify(query),
    }));
    expect(storeDaily).toHaveBeenCalledWith('team','mei',{ ...original, source:binding.name + ' · daily' },3);
  });

  it('reads 1,000 distinct SPUs on one snapshot with deterministic per-page keys and writes only the complete day', async () => {
    const requests: { input:string; operationId:string }[] = [];
    vi.mocked(readConnection).mockImplementation(async arg => {
      const q = JSON.parse(arg.input);
      const index = q.cursor ? Number(q.cursor.slice(1)) : 0;
      expect(q).toEqual({ ...query, ...(index && { snapshot:'r7', cursor:'c' + index }) });
      expect(arg).toMatchObject({ connectionId:binding.id, workspaceId:'team', actorId:'mei' });
      expect(storeDaily).toHaveBeenCalledTimes(Math.floor(requests.length / 8));
      requests.push({ input:arg.input, operationId:arg.operationId });
      const text = JSON.stringify(page(0, {
        products:Array.from({ length:125 }, (_, i) => product(index * 125 + i)),
        ...(index && { cursor:q.cursor }), nextCursor:index === 7 ? null : 'c' + (index + 1),
      }));
      expect(Buffer.byteLength(text)).toBeLessThan(32768);
      return { text };
    });
    for (let replay = 0; replay < 2; replay++) {
      const response = await POST(request());
      expect(await response.json()).toEqual({ ...query, revision:4, products:1000 });
    }
    expect(new Set(requests.slice(0,8).map(r => r.operationId)).size).toBe(8);
    expect(requests.slice(8)).toEqual(requests.slice(0,8));
    expect(storeDaily).toHaveBeenCalledTimes(2);
    const [ws,actor,file,revision] = vi.mocked(storeDaily).mock.calls[0];
    expect([ws,actor,revision,file.source]).toEqual(['team','mei',3,binding.name + ' · daily · 快照 r7']);
    expect(file.products).toEqual(Array.from({ length:1000 }, (_, i) => product(i)));
  });

  it.each([
    ['store', { store:'other' }], ['site',{ site:'CA' }], ['day',{ day:'2026-11-28' }],
    ['source',{ source:'other' }], ['snapshot',{ snapshot:'r8' }], ['missing snapshot',{ snapshot:undefined }],
    ['wrong page',{ cursor:'another' }], ['cursor loop',{ nextCursor:'next' }], ['duplicate SPU',{ products:[product(0)] }],
  ])('discards previous pages on %s mismatch', async (_name, change) => {
    vi.mocked(readConnection).mockResolvedValueOnce({ text:JSON.stringify(page(0,{ nextCursor:'next' })) })
      .mockResolvedValueOnce({ text:JSON.stringify(page(1,change as object)) });
    expect((await POST(request())).status).toBe(409);
    expect(storeDaily).not.toHaveBeenCalled();
  });

  it('rejects cursor without snapshot, non-progress, and longer cycles before another read', async () => {
    for (const first of [page(0,{ nextCursor:'c1',snapshot:undefined }), page(0,{ nextCursor:'c1',products:[] })]) {
      vi.mocked(readConnection).mockResolvedValueOnce({ text:JSON.stringify(first) });
      expect((await POST(request())).status).toBe(409);
    }
    for (const [i,nextCursor] of ['c1','c2','c1'].entries())
      vi.mocked(readConnection).mockResolvedValueOnce({ text:JSON.stringify(page(i,{ nextCursor })) });
    expect((await POST(request())).status).toBe(409);
    expect(readConnection).toHaveBeenCalledTimes(5);
    expect(storeDaily).not.toHaveBeenCalled();
  });

  it('does not save after later-page read denial or binding or edit access revocation', async () => {
    vi.mocked(readConnection).mockResolvedValueOnce({ text:JSON.stringify(page(0,{ nextCursor:'more' })) })
      .mockRejectedValueOnce(new WorkbenchProblem(403,'已撤权'));
    expect((await POST(request())).status).toBe(403);
    vi.mocked(readConnection).mockResolvedValue({ text:JSON.stringify(page(0)) });
    vi.mocked(dailyReportConnections).mockResolvedValueOnce([binding]).mockResolvedValueOnce([]);
    expect((await POST(request())).status).toBe(409);
    vi.mocked(requireWorkbenchAccess).mockResolvedValueOnce(scope).mockRejectedValueOnce(new WorkbenchProblem(403,'已撤权'));
    expect((await POST(request())).status).toBe(403);
    expect(storeDaily).not.toHaveBeenCalled();
  });

  it('accepts all 10,000 products including the last record of the terminal page', async () => {
    let start = 0;
    const read = async () => {
      const products = Array.from({ length:100 }, (_, i) => product(start + i));
      start += products.length;
      return { text:JSON.stringify(page(0,{ products, nextCursor:start < 10000 ? 'p' + start : null })) };
    };
    const { file } = await fetchDaily(query,requestId,read,signal());
    expect(file.products).toHaveLength(10000);
    expect(file.products.at(-1)).toEqual(product(9999));
  });

  it('rejects malformed terminal pages and unrecognized destination fields before saving', async () => {
    for (const [text,status] of [
      ['{',502],
      [JSON.stringify(page(1,{ url:'https://example.invalid/other' })),422],
      [JSON.stringify(page(1,{ products:[{ ...product(1),units:-1 }] })),422],
    ] as const) {
      vi.mocked(readConnection).mockResolvedValueOnce({ text:JSON.stringify(page(0,{ nextCursor:'next' })) })
        .mockResolvedValueOnce({ text });
      expect((await POST(request())).status).toBe(status);
      expect(storeDaily).not.toHaveBeenCalled();
    }
  });

  it('enforces decoded UTF-8 bytes even with a short character count', async () => {
    const read = vi.fn(async () => ({ text:'汉'.repeat(11000) }));
    await expect(fetchDaily(query,requestId,read,signal())).rejects.toMatchObject({ status:413 });
  });

  it.each(['pages','bytes','products'] as const)('bounds aggregate %s without accepting a partial result', async limit => {
    let completed = 0;
    const read = async () => {
      const i = completed++;
      const products = Array.from({ length:limit === 'products' ? 100 : 1 }, (_, n) => product(i * 100 + n));
      const text = JSON.stringify(page(i,{ nextCursor:'p' + (i+1),products }));
      return { text:limit === 'bytes' ? text.padEnd(fetchLimits.pageBytes) : text };
    };
    await expect(fetchDaily(query,requestId,read,signal())).rejects.toMatchObject({ status:413 });
    const expected = limit === 'pages' ? fetchLimits.pages :
      limit === 'bytes' ? fetchLimits.totalBytes / fetchLimits.pageBytes + 1 : fetchLimits.products / 100 + 1;
    expect(completed).toBe(expected);
  });
});
