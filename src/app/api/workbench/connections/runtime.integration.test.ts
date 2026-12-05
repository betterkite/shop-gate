import { openWorkbenchDatabase } from '../../../../../scripts/checks/isolated-postgres.mjs';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { type AddressInfo } from 'node:net';
import { PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { getAuthSession } from '@/lib/auth/access';
import { GET as listRoute, POST as bindRoute } from '@/app/api/workbench/connections/route';
import { POST as invokeRoute } from '@/app/api/workbench/connections/[id]/[action]/route';
import { connectionQuery, type ConnectionCursors, type Binding, type CatalogItem, type ConnectionDashboard } from '@/lib/workbench/connections/types';
import { bindConnection, connectionDashboard, listConnectionChoices, setConnectionEnabled } from '@/lib/workbench/connections/store';
import { deliverConnection, discoverConnection, readConnection } from '@/lib/workbench/connections/runtime';

// Always provision a private cluster. The application's configured datasource is never used.
const fixture = vi.hoisted(() => ({} as { db: PrismaClient }));
vi.mock('@/lib/db/client', () => ({ get prisma() { return fixture.db; } }));
vi.mock('@/lib/auth/access', () => ({ getAuthSession: vi.fn() }));
describe.runIf(process.env.SHOPGATE_CONNECTIONS_TEST_POSTGRES === '1')('workspace connection operations on isolated PostgreSQL', () => {
  let fixtureDb: Awaited<ReturnType<typeof openWorkbenchDatabase>>;
  const owner = 'connection-' + randomUUID();
  const member = 'connection-' + randomUUID();
  const personal = 'account:' + owner;
  const team = 'connection-' + randomUUID();
  let db: PrismaClient;
  const scope = (connectionId: string, workspaceId = personal, actorId = owner) => ({
    actorId, workspaceId, connectionId, operationId: randomUUID(), signal: new AbortController().signal,
  });
  beforeAll(async () => {
    fixtureDb = await openWorkbenchDatabase([
      '20261204010300_workbench_connections',
    ], { legacy: true });
    db = fixture.db = new PrismaClient({ datasourceUrl: fixtureDb.url });
    await db.authUser.createMany({ data: [owner, member].map(id => ({ id, name: '连接验收', email: id + '@example.invalid', role: id === owner ? 'admin' : 'member' })) });
    await db.project.create({ data: { id: team, name: '连接验收', ownerId: owner } });
    vi.stubEnv('SHOPGATE_WORKBENCH_CONNECTIONS', JSON.stringify([
      { id: 'channel', label: '验收渠道', adapter: 'webhook', endpointRef: 'SHOPGATE_WB_DEST_FIXTURE', workspaceIds: [team] },
    ]));
    vi.stubEnv('SHOPGATE_WB_DEST_FIXTURE', 'https://fixture.invalid/inbox');
  }, 60000);
  afterEach(() => vi.unstubAllGlobals());
  afterAll(async () => {
    vi.unstubAllEnvs();
    try { await db?.$disconnect(); } finally { await fixtureDb?.close(); }
  }, 15000);
  it('commits inbox delivery, receipt and accounting once under concurrent replay; isolates text by workspace', async () => {
    const inbox = await bindConnection(personal, owner, 'inbox');
    const cmd = { ...scope(inbox.id), text: '本周库存汇总' };
    const results = await Promise.all([deliverConnection(cmd), deliverConnection(cmd)]);
    expect(results[0]).toEqual(results[1]);
    const { receipt } = results[0];
    expect(await db.usageEvent.count({ where: { sourceId: receipt } })).toBe(1);
    expect((await connectionDashboard(personal)).inbox).toEqual([expect.objectContaining({ id: receipt, text: cmd.text })]);
    await expect(deliverConnection({ ...cmd, text: '不同消息' })).rejects.toMatchObject({ code: 'OPERATION_CONFLICT' });
    await expect(deliverConnection({ ...cmd, workspaceId: team })).rejects.toMatchObject({ code: 'BINDING_NOT_FOUND' });
    await expect(deliverConnection({ ...cmd, actorId: member })).rejects.toMatchObject({ status: 404 });
    const search = await bindConnection(personal, owner, 'inbox-search');
    await expect(readConnection({ ...scope(search.id), input: '库存' })).resolves.toEqual({ text: cmd.text });
    const scopedSearch = await bindConnection(team, owner, 'inbox-search');
    expect((await readConnection({ ...scope(scopedSearch.id, team), input: '库存' })).text).not.toContain(cmd.text);
    expect((await connectionDashboard(team)).inbox).toHaveLength(0);
    await setConnectionEnabled(personal, inbox.id, false);
    await expect(deliverConnection({ ...cmd, operationId: randomUUID() })).rejects.toMatchObject({ code: 'BINDING_DISABLED' });
    expect(await listConnectionChoices(personal, 'deliver')).toEqual([]);
    expect(await setConnectionEnabled(personal, inbox.id, true)).toMatchObject({ enabled: true });
  });
  it('keeps an indeterminate external attempt and charge durable across concurrent retries and transport failure', async () => {
    const channel = await bindConnection(team, owner, 'channel');
    const cmd = { ...scope(channel.id, team), text: '交接记录' };
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const transport = vi.fn<typeof fetch>(async (_url, init) => {
      expect(new Headers(init?.headers).get('idempotency-key')).toMatch(/^[a-f0-9-]{36}$/);
      entered.resolve();
      await release.promise;
      throw new Error('fixture network disconnected after acceptance');
    });
    vi.stubGlobal('fetch', transport);
    await discoverConnection(scope(channel.id, team));
    expect(transport).not.toHaveBeenCalled();
    const first = deliverConnection(cmd);
    try {
      await entered.promise;
      await expect(deliverConnection(cmd)).rejects.toMatchObject({ code: 'DELIVERY_PENDING' });
    } finally { release.resolve(); }
    await expect(first).rejects.toMatchObject({ code: 'DELIVERY_UNKNOWN' });
    await expect(deliverConnection(cmd)).rejects.toMatchObject({ code: 'DELIVERY_UNKNOWN' });
    expect(transport).toHaveBeenCalledTimes(1);
    const record = (await connectionDashboard(team)).activity.find(row => row.label === '验收渠道' && row.kind === 'deliver');
    expect(record?.status).toBe('unknown');
    expect(await db.usageEvent.count({ where: { sourceId: record!.id } })).toBe(1);
    expect(JSON.stringify(await connectionDashboard(team))).not.toMatch(/fixture\.invalid|SHOPGATE_WB_DEST/);
  });
  it('requires a new binding when operators change the destination and checks actor access on execution', async () => {
    const old = await bindConnection(team, owner, 'channel');
    const transport = vi.fn<typeof fetch>(async () => Response.json({ accepted: true }));
    vi.stubGlobal('fetch', transport);
    vi.stubEnv('SHOPGATE_WB_DEST_FIXTURE', 'https://replacement.invalid/inbox');
    expect(await listConnectionChoices(team, 'deliver')).toEqual([]);
    await expect(deliverConnection({ ...scope(old.id, team), text: '消息' })).rejects.toMatchObject({ code: 'TARGET_UNAVAILABLE' });
    const updated = await bindConnection(team, owner, 'channel');
    expect(updated.id).not.toBe(old.id);
    await expect(deliverConnection({ ...scope(updated.id, team, member), text: '消息' })).rejects.toMatchObject({ status: 404 });
    expect(transport).not.toHaveBeenCalled();
    const cmd = { ...scope(updated.id, team), text: '消息' };
    const result = await deliverConnection(cmd);
    expect(await deliverConnection(cmd)).toEqual(result);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0][0]).toBe('https://replacement.invalid/inbox');
  });
  it('calls only the fixed data endpoint, replays its stored result, and refuses redirects on loopback', async () => {
    const routes: string[] = [];
    const server = createServer((req, res) => {
      const url = new URL(req.url!, 'http://127.0.0.1');
      routes.push(req.method + ' ' + url.pathname);
      if (url.searchParams.get('q') === 'redirect') {
        res.writeHead(307, { location: '/another' }); res.end(); return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: '结果 ' + url.searchParams.get('q') }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const original = process.env.SHOPGATE_WORKBENCH_CONNECTIONS!;
    try {
      vi.stubEnv('SHOPGATE_WB_DEST_DATA', 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/search');
      vi.stubEnv('SHOPGATE_WORKBENCH_CONNECTIONS', JSON.stringify([...JSON.parse(original), {
        id: 'items', label: '商品查询', workspaceIds: [team], adapter: 'data', method: 'lookup_product', endpointRef: 'SHOPGATE_WB_DEST_DATA',
      }]));
      const data = await bindConnection(team, owner, 'items');
      expect(await discoverConnection(scope(data.id, team))).toEqual({ method: 'lookup_product' });
      const cmd = { ...scope(data.id, team), input: 'A/B?库存=3' };
      expect(await readConnection(cmd)).toEqual({ text: '结果 A/B?库存=3' });
      expect(await readConnection(cmd)).toEqual({ text: '结果 A/B?库存=3' });
      await expect(readConnection({ ...cmd, operationId: randomUUID(), input: 'redirect' })).rejects.toMatchObject({ code: 'READ_FAILED' });
      await expect(readConnection({ ...cmd, operationId: randomUUID(), signal: AbortSignal.abort() })).rejects.toThrow();
      expect(routes).toEqual(['HEAD /search', 'GET /search', 'GET /search']);
    } finally {
      vi.stubEnv('SHOPGATE_WORKBENCH_CONNECTIONS', original);
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
  it('onboards a registered OpenAPI GET via HTTP routes and reuses its scoped, metered binding on loopback', async () => {
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(req.method + ' ' + req.url);
      if (req.headers.authorization !== 'Bearer fixture-service-token') { res.writeHead(401); res.end(); return; }
      if (req.url?.includes('redirect')) { res.writeHead(307, { location: '/wrong-route' }); res.end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ stock: 17, memo: '周盘点', privateNote: 'private-field-for-fixture' }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const original = process.env.SHOPGATE_WORKBENCH_CONNECTIONS!;
    const path = '/stock/{sku}';
    const operation = { operationId: 'stockBySku', parameters: [
      { name: 'sku', in: 'path', required: true, schema: { type: 'string' } },
      { name: 'details', in: 'query', schema: { type: 'boolean' } },
    ], responses: { '200': { content: { 'application/json': {} } } } };
    const spec = { openapi: '3.0.3', info: { title: '仓库夹具', version: '1' },
      servers: [{ url: 'http://127.0.0.1:1/never-called' }], paths: { [path]: { get: operation, delete: { operationId: 'purge' } } } };
    const grant = { operationId: 'stockBySku', path, responseFields: ['stock','memo'] };
    const registry = { id: 'local-stock', label: '仓库', adapter: 'openapi', capability: 'read', workspaceIds: [team],
      endpointRef: 'SHOPGATE_WB_DEST_WAREHOUSE', descriptionRef: 'SHOPGATE_WB_SPEC_WAREHOUSE',
      credentialRef: 'SHOPGATE_WB_TOKEN_WAREHOUSE', operations: [grant] };
    const url = 'http://shopgate.invalid/api/workbench/connections?workspace_id=' + team;
    const post = (payload: object) => new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    try {
      vi.stubEnv('SHOPGATE_AUTH_MODE', 'local');
      const user = await db.authUser.findUniqueOrThrow({ where: { id: owner } });
      const session = await db.authSession.create({ data: { id: randomUUID(), userId: owner, token: randomUUID(),
        expiresAt: new Date(Date.now() + 60000) } });
      vi.mocked(getAuthSession).mockResolvedValue({ user, session });
      vi.stubEnv('SHOPGATE_WORKBENCH_CONNECTIONS', JSON.stringify([registry]));
      vi.stubEnv('SHOPGATE_WB_DEST_WAREHOUSE', 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1/');
      vi.stubEnv('SHOPGATE_WB_TOKEN_WAREHOUSE', 'fixture-service-token');
      vi.stubEnv('SHOPGATE_WB_SPEC_WAREHOUSE', JSON.stringify(spec));
      const list = await listRoute(new Request(url));
      expect(list.status).toBe(200);
      const { data }: { data: ConnectionDashboard } = await list.json();
      const item = data.catalog.find(i => i.adapter === 'openapi') as CatalogItem;
      expect(item.capability).toBe('read');
      expect(data.openapiServices).toEqual([{ id: 'local-stock', label: '仓库', diagnostics: ['已跳过 1 个非 GET 操作。'] }]);
      expect(JSON.stringify(data)).not.toMatch(/SHOPGATE_WB_|fixture-service-token|127\.0\.0\.1/);
      expect((await bindRoute(post({ catalog_id: item.id, expected_revision: '0'.repeat(64) }))).status).toBe(409);
      expect((await bindRoute(post({ catalog_id: item.id, expected_revision: item.openapi!.revision, path: '/other' }))).status).toBe(422);
      const bound = await bindRoute(post({ catalog_id: item.id, expected_revision: item.openapi!.revision }));
      expect(bound.status).toBe(200);
      const { data: binding }: { data: Binding } = await bound.json();
      const invoke = (action: string, payload: object) => invokeRoute(post(payload), { params: Promise.resolve({ id: binding.id, action }) });
      expect(await listConnectionChoices(team, 'read')).toContainEqual({ id: binding.id, name: binding.name });
      expect((await discoverConnection(scope(binding.id, team))).method).toBe('stockBySku');
      expect((await invoke('deliver', { operation_id: randomUUID(), text: '禁止投递' })).status).toBe(422);
      const operation_id = randomUUID();
      expect((await invoke('read', { operation_id, input: '{"sku":"a","details":[]}' })).status).toBe(422);
      expect(requests).toEqual([]);
      const payload = { operation_id, input: '{"sku":"a","details":true}' };
      for (let i = 0; i < 2; i++) {
        const res = await invoke('read', payload);
        expect(res.status).toBe(200);
        expect(JSON.parse((await res.json()).data.text)).toEqual({ stock: 17, memo: '周盘点' });
      }
      const record = (await connectionDashboard(team)).activity.find(a => a.label === binding.name && a.kind === 'read');
      expect(await db.usageEvent.count({ where: { sourceId: record!.id } })).toBe(1);
      expect((await invoke('read', { operation_id: randomUUID(), input: '{"sku":"redirect"}' })).status).toBe(502);
      await expect(readConnection({ ...scope(binding.id), input: payload.input })).rejects.toMatchObject({ code: 'BINDING_NOT_FOUND' });
      vi.stubEnv('SHOPGATE_WORKBENCH_CONNECTIONS', JSON.stringify([{ ...registry, operations: [{ ...grant, responseFields: ['stock'] }] }]));
      expect(await listConnectionChoices(team, 'read')).not.toContainEqual({ id: binding.id, name: binding.name });
      expect((await invoke('read', { ...payload, operation_id: randomUUID() })).status).toBe(409);
      expect(requests).toEqual(['GET /v1/stock/a?details=true', 'GET /v1/stock/redirect']);
    } finally {
      vi.stubEnv('SHOPGATE_WORKBENCH_CONNECTIONS', original);
      vi.mocked(getAuthSession).mockReset();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
  it('pages both histories independently through tied timestamps, backwards and across new arrivals', async () => {
    const createSpace = async () => {
      const { id } = await db.project.create({ data: { name: '分页验收', ownerId: owner } });
      return { ws: id, binding: (await bindConnection(id, owner, 'inbox')).id };
    };
    const main = await createSpace(), other = await createSpace();
    async function seed({ ws, binding }: typeof main, start: number, end: number, every: number) {
      await db.$executeRaw`INSERT INTO workbench_connection_operations
        (id, workspace_id, connection_id, actor_id, operation_id, kind, input_hash, status, inbox_text, created_at)
        SELECT ${binding} || '-' || lpad(i::text, 3, '0'), ${ws}, ${binding}, ${owner}, i::text,
          CASE WHEN i % ${every}::int = 0 THEN 'deliver' ELSE 'read' END, 'fixture', 'succeeded',
          CASE WHEN i % ${every}::int = 0 THEN '消息 ' || i::text END,
          '2026-12-01 23:59:59.987+08'::timestamptz + (i / 13) * interval '1 millisecond'
        FROM generate_series(${start}::int, ${end}::int) AS s(i)`;
    }
    vi.stubEnv('SHOPGATE_AUTH_MODE', 'local');
    const user = await db.authUser.findUniqueOrThrow({ where: { id: owner } });
    const session = await db.authSession.create({ data: { id: randomUUID(), userId: owner, token: randomUUID(), expiresAt: new Date(Date.now() + 60000) } });
    vi.mocked(getAuthSession).mockResolvedValue({ user, session });
    function requestPage(ws: string, cursors: ConnectionCursors = {}) {
      return listRoute(new Request('http://shopgate.invalid/api/workbench/connections?' + connectionQuery(ws, cursors)));
    }
    async function load(ws: string, cursors: ConnectionCursors = {}): Promise<ConnectionDashboard> {
      const response = await requestPage(ws, cursors);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toContain('no-store');
      return (await response.json()).data;
    }
    const noLinks = { previous: null, next: null };
    try {
      const empty = await load(main.ws);
      expect(empty).toMatchObject({ inbox: [], activity: [], pagination: { inbox: noLinks, activity: noLinks } });
      await seed(main, 1, 86, 2); // 43 messages, 86 operations; both page boundaries fall within timestamp ties.
      await seed(other, 1, 60, 3); // Exactly one full inbox page and two full operation pages.
      const first = await load(main.ws);
      expect(first.inbox).toHaveLength(20);
      expect(first.activity).toHaveLength(30);
      expect(first.pagination.inbox.previous).toBeNull();
      expect(first.pagination.activity.previous).toBeNull();
      const inbox = first.pagination.inbox.next!, activity = first.pagination.activity.next!;
      const inboxOnly = await load(main.ws, { inbox });
      expect(inboxOnly.activity).toEqual(first.activity);
      const activityOnly = await load(main.ws, { activity });
      expect(activityOnly.inbox).toEqual(first.inbox);

      // Newer messages arrive after the first screen. A return cursor retains the original upper bound.
      await seed(main, 87, 91, 2);
      const second = await load(main.ws, { inbox, activity });
      expect(second.inbox).toEqual(inboxOnly.inbox);
      expect(second.activity).toEqual(activityOnly.activity);
      const third = await load(main.ws, { inbox: second.pagination.inbox.next!, activity: second.pagination.activity.next! });
      expect(third.inbox).toHaveLength(3);
      expect(third.activity).toHaveLength(26);
      expect(third.pagination.inbox.next).toBeNull();
      expect(third.pagination.activity.next).toBeNull();
      const originalIds = Array.from({ length: 86 }, (_, n) => main.binding + '-' + String(86 - n).padStart(3, '0'));
      expect([first, second, third].flatMap(d => d.activity.map(row => row.id))).toEqual(originalIds);
      expect([first, second, third].flatMap(d => d.inbox.map(row => row.id))).toEqual(originalIds.filter((_, n) => n % 2 === 0));
      const back = await load(main.ws, { inbox: third.pagination.inbox.previous!, activity: third.pagination.activity.previous! });
      expect(back.inbox).toEqual(second.inbox);
      expect(back.activity).toEqual(second.activity);
      const backFirst = await load(main.ws, { inbox: back.pagination.inbox.previous!, activity: back.pagination.activity.previous! });
      expect(backFirst.inbox).toEqual(first.inbox);
      expect(backFirst.activity).toEqual(first.activity);
      expect(backFirst.pagination).toEqual(first.pagination);
      const latest = await load(main.ws);
      expect(latest.inbox[0].text).toBe('消息 90');
      expect(latest.activity[0].id).toBe(main.binding + '-091');

      expect((await requestPage(other.ws, { inbox })).status).toBe(400);
      expect((await requestPage(main.ws, { activity: inbox })).status).toBe(400);
      expect((await requestPage(main.ws, { activity: 'broken' })).status).toBe(400);
      const exact = await load(other.ws);
      expect(exact.inbox).toHaveLength(20);
      expect(exact.pagination.inbox).toEqual(noLinks);
      const last = await load(other.ws, { activity: exact.pagination.activity.next! });
      expect(last.activity).toHaveLength(30);
      expect(last.pagination.activity.next).toBeNull();
      // Old bookmarks remain recoverable if their rows have since been removed.
      await db.$executeRaw`DELETE FROM workbench_connection_operations WHERE workspace_id = ${other.ws}`;
      expect(await load(other.ws, { activity: exact.pagination.activity.next! })).toMatchObject({ activity: [], pagination: { activity: noLinks } });
    } finally { vi.mocked(getAuthSession).mockReset(); }
  }, 20000);
  it('rolls back the claim on hard quota denial, before accessing the destination', async () => {
    const workspaceId = 'account:' + member;
    for (const permissionKey of ['workbench.read', 'workbench.deliver']) {
      await db.userPermissionOverride.create({ data: { userId: member, permissionKey, effect: 'allow' } });
    }
    await db.userQuotaOverride.create({ data: { userId: member, metric: 'operations.brief_sends.daily', windowType: 'day', enforcement: 'hard', limit: 1n } });
    const connection = await bindConnection(workspaceId, member, 'inbox');
    const cmd = { ...scope(connection.id, workspaceId, member), text: '配额检查' };
    await deliverConnection({ ...cmd, operationId: randomUUID(), text: '已使用一次配额' });
    await expect(deliverConnection(cmd)).rejects.toMatchObject({ status: 429 });
    const dashboard = await connectionDashboard(workspaceId);
    expect(dashboard.activity).toHaveLength(1);
    expect(dashboard.inbox.map(row => row.text)).toEqual(['已使用一次配额']);
    await db.userQuotaOverride.updateMany({ where: { userId: member }, data: { limit: 2n } });
    expect(await deliverConnection(cmd)).toMatchObject({ receipt: expect.any(String) });
  });
});
