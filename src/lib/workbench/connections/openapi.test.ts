import { describe, expect, it, vi } from 'vitest';
import { readRemote } from './adapters';
import { resolveCatalog } from './catalog';
import { inspectDescription, safeRoute } from './openapi-description';
import { operationUrl } from './openapi-request';

const grant = { operationId: 'getStock', path: '/inventory/{sku}', responseFields: ['sku', 'quantity'] };
const service = { id: 'warehouse', label: '仓库', adapter: 'openapi', capability: 'read', workspaceIds: ['team'],
  endpointRef: 'SHOPGATE_WB_DEST_STOCK', descriptionRef: 'SHOPGATE_WB_SPEC_STOCK', credentialRef: 'SHOPGATE_WB_TOKEN_STOCK', operations: [grant] };
const sku = { in: 'path', name: 'sku', required: true, schema: { type: 'string' } };
const limit = { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 5 } };
const responses = { '200': { content: { 'application/json': {} } } };
const get = { operationId: grant.operationId, responses, parameters: [limit] };
const pathItem = { parameters: [{ $ref: '#/components/parameters/Sku' }], get };
const spec = { openapi: '3.1.0', servers: [{ url: 'http://127.0.0.1:1/unused' }], components: { parameters: { Sku: sku } },
  paths: { [grant.path]: pathItem, '/inventory/status': { get: { operationId: 'localStatus' } },
    '/write': { post: { operationId: 'writeStock' } } } };
const env = { SHOPGATE_WORKBENCH_CONNECTIONS: JSON.stringify([service]), SHOPGATE_WB_DEST_STOCK: 'https://warehouse.invalid/v1/',
  SHOPGATE_WB_SPEC_STOCK: JSON.stringify(spec), SHOPGATE_WB_TOKEN_STOCK: 'fixture-"token' };
const signal = new AbortController().signal;
const target = () => resolveCatalog('team', env).targets.find(t => t.operation)!;

describe('operator-declared OpenAPI operations', () => {
  it('exposes only scoped GET operations and sanitized metadata for local-file onboarding', () => {
    const catalog = resolveCatalog('team', env);
    const item = target().item;
    expect(item).toMatchObject({ method: 'getStock', capability: 'read', ready: true, openapi: { path: grant.path,
      parameters: [{ name: 'limit', type: 'integer', required: false }, { name: 'sku', type: 'string', required: true }] } });
    expect(catalog.targets.filter(t => t.operation)).toHaveLength(1);
    expect(catalog.openapiServices[0].diagnostics).toEqual(['已跳过 1 个未登记的 GET 路径。', '已跳过 1 个非 GET 操作。']);
    expect(JSON.stringify([item, catalog.openapiServices])).not.toMatch(/SHOPGATE_WB_|fixture-|warehouse\.invalid|127\.0\.0\.1/);
    expect(resolveCatalog('other', env).openapiServices).toEqual([]);
    expect(resolveCatalog('team', { ...env, SHOPGATE_WB_TOKEN_STOCK: '' }).targets.find(t => t.operation)?.item.ready).toBe(false);
  });
  it.each([
    { get: { ...get, parameters: [{ $ref: 'https://example.invalid/schema' }] } },
    { get: { ...get, parameters: [{ ...limit, in: 'header' }] } },
    { get: { ...get, parameters: [{ ...limit, name: 'access_token' }] } },
    { get: { ...get, parameters: [{ ...limit, schema: { type: 'array' } }] } },
    { get: { ...get, parameters: [{ ...limit, schema: { type: 'string', pattern: '.*' } }] } },
    { get: { ...get, requestBody: {} } }, { get: { ...get, responses: {} } }, { post: get },
  ])('skips unsupported operation declarations with local diagnostics', overrides => {
    const result = inspectDescription(JSON.stringify({ ...spec, paths: { [grant.path]: { ...overrides, parameters: [sku] } } }), [grant]);
    expect(result.operations).toEqual([]);
    expect(result.diagnostics.join(' ')).toContain('getStock');
    expect(result.diagnostics.join(' ')).not.toContain('example.invalid');
  });
  it('rejects duplicate operation identifiers, oversized documents and non-OpenAPI sources', () => {
    const duplicate = { ...spec, paths: { ...spec.paths, '/other': { get } } };
    expect(inspectDescription(JSON.stringify(duplicate), [grant]).operations).toEqual([]);
    for (const text of ['https://example.invalid/doc', '{}', ' '.repeat(65537)]) {
      expect(inspectDescription(text, [grant])).toMatchObject({ operations: [], diagnostics: [expect.any(String)] });
    }
    expect(() => resolveCatalog('team', { ...env, SHOPGATE_WORKBENCH_CONNECTIONS: JSON.stringify([{ ...service, capability: 'deliver' }]) })).toThrow();
  });
  it('bounds route templates, individual path segments, parameter types and ranges', () => {
    for (const path of ['//other.invalid/path', '/x/../secret', '/path%2Fextra', '/x?y', '/{missing', '/a\\\\b']) expect(safeRoute(path)).toBe(false);
    const op = target().operation!;
    for (const input of [{}, { sku: '/' }, { sku: '..' }, { sku: '%2f' }, { sku: 'status' }, { sku: '1', limit: 6 },
      { sku: '1', limit: '2' }, { sku: '1', url: 'https://other.invalid/' }, { sku: [] }]) {
      expect(() => operationUrl(env.SHOPGATE_WB_DEST_STOCK, op, JSON.stringify(input))).toThrow();
    }
    expect(operationUrl(env.SHOPGATE_WB_DEST_STOCK, op, '{"sku":"商品","limit":3}').href)
      .toBe('https://warehouse.invalid/v1/inventory/%E5%95%86%E5%93%81?limit=3');
  });
  it('resolves local component schemas and enforces scalar formats, enums and overrides', () => {
    const local = { ...spec, components: { ...spec.components, schemas: { Day: { type: 'string', format: 'date' } } },
      paths: { [grant.path]: { parameters: [sku, limit], get: { ...get, parameters: [
        { ...limit, schema: { type: 'integer', format: 'int32', enum: [8, 9] } },
        { name: 'day', in: 'query', required: true, schema: { $ref: '#/components/schemas/Day' } },
      ] } } } };
    const result = inspectDescription(JSON.stringify(local), [grant]);
    expect(result.diagnostics).toEqual([]);
    const run = (limit: number, day: string) => operationUrl('https://warehouse.invalid/v1', result.operations[0], JSON.stringify({ sku: 'A', limit, day }));
    expect(run(8, '2024-02-29').searchParams.get('day')).toBe('2024-02-29');
    expect(() => run(2, '2024-02-29')).toThrow();
    expect(() => run(8, '2025-02-29')).toThrow();
  });
  it('projects only registered scalar response fields and redacts escaped credentials before serialization', async () => {
    const t = target();
    const transport = vi.fn<typeof fetch>(async () => Response.json([{ sku: env.SHOPGATE_WB_TOKEN_STOCK, quantity: 10, hidden: 'fixture-private' }]));
    const result = await readRemote(t, '{"sku":"a"}', signal, transport);
    expect(JSON.parse(result)).toEqual([{ sku: '［已隐藏］', quantity: 10 }]);
    const [url, init] = transport.mock.calls[0];
    expect(String(url)).toBe('https://warehouse.invalid/v1/inventory/a');
    expect(init).toMatchObject({ method: 'GET', redirect: 'error', signal });
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + env.SHOPGATE_WB_TOKEN_STOCK);
  });
  it.each([() => new Response('private'), () => Response.json({ hidden: 'private' }),
    () => Response.json({ sku: { secret: 'private' } }), () => Response.json(Array(101).fill({ sku: 'a' })),
    () => Response.json({ sku: 'x'.repeat(65537) }), () => Response.json({ error: 'private' }, { status: 403 })])(
    'fails closed on undeclared, oversized, nested or failed responses', async response => {
      await expect(readRemote(target(), '{"sku":"a"}', signal, async () => response())).rejects.toMatchObject({ code: 'READ_FAILED' });
    });
});
