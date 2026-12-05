import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { catalogFor, resolveCatalog, ConnectionError, type Target } from './catalog';
import { businessAdapter, requireBusinessManager } from './business-management';
import { connectionHistory } from './history';
import {
  type ConnectionCursors,
  type Adapter,
  type Binding,
  type ConnectionDashboard,
  type Health,
} from './types';

export type Tx = Prisma.TransactionClient;
export interface BindingRow {
  id: string;
  catalog_id: string;
  revision: string;
  label: string;
  adapter: Adapter;
  enabled: boolean;
  health: Health;
  checked_at: Date | null;
}

const columns = Prisma.sql`id, catalog_id, revision, label, adapter, enabled, health, checked_at`;
const missing = () => new ConnectionError(404, 'BINDING_NOT_FOUND', '当前工作区找不到这个连接。');

function viewBinding(row: BindingRow, targets: Target[]): Binding {
  const match = targets.find((t) => t.item.id === row.catalog_id && t.revision === row.revision);
  const capability = ['inbox-search', 'brave-search', 'table-runner', 'data', 'mcp', 'openapi'].includes(
    row.adapter,
  )
    ? 'read'
    : 'deliver';
  return {
    label: row.label,
    capability,
    method: '',
    adapter: row.adapter,
    ready: false,
    ...match?.item,
    id: row.id,
    catalogId: row.catalog_id,
    name: match?.item.label ?? row.label,
    enabled: row.enabled,
    current: Boolean(match),
    health: row.health,
    checkedAt: row.checked_at?.toISOString() ?? null,
  };
}

async function listBindings(workspaceId: string, targets: Target[]) {
  const rows = await prisma.$queryRaw<BindingRow[]>`SELECT ${columns} FROM workbench_connections
    WHERE workspace_id = ${workspaceId} ORDER BY created_at, id`;
  return rows.map((row) => viewBinding(row, targets));
}

export async function agentReadBindings(workspaceId: string) {
  const bindings = await listBindings(workspaceId, catalogFor(workspaceId));
  return bindings
    .filter(
      (b) =>
        b.enabled &&
        b.current &&
        b.ready &&
        b.capability === 'read' &&
        ['data', 'openapi', 'mcp', 'table-runner'].includes(b.adapter),
    )
    .map(({ id, name, catalogId, method, arguments: args, openapi, adapter, identityLabel }) => ({
      ...(identityLabel && {identityLabel}),
      id,
      name,
      catalogId,
      method,
      adapter,
      arguments: args ?? openapi?.parameters,
    }));
}

export async function dailyReportConnections(workspaceId: string) {
  const rows = await listBindings(workspaceId, catalogFor(workspaceId));
  return rows
    .filter((b) => b.current && b.enabled && b.ready && b.method === 'temu_daily_report')
    .map(({ id, name }) => ({ id, name }));
}

export async function boundWebSearch(workspaceId: string) {
  const bindings = (await listBindings(workspaceId, catalogFor(workspaceId))).filter(
    (b) => b.adapter === 'brave-search' && b.current && b.ready && b.enabled,
  );
  if (bindings.length !== 1)
    throw new ConnectionError(409, 'SEARCH_BINDING', '请在连接器启用一个网页检索服务。');
  return bindings[0];
}

export async function listConnectionChoices(workspaceId: string, capability: 'read' | 'deliver') {
  return (await listBindings(workspaceId, catalogFor(workspaceId)))
    .filter((row) => row.current && row.ready && row.enabled && row.capability === capability)
    .map(({ id, name }) => ({ id, name }));
}

export async function connectionDashboard(
  workspaceId: string,
  cursors: ConnectionCursors = {},
): Promise<ConnectionDashboard> {
  const { targets, openapiServices } = resolveCatalog(workspaceId);
  const [connections, history] = await Promise.all([
    listBindings(workspaceId, targets),
    connectionHistory(workspaceId, cursors),
  ]);
  return { catalog: targets.map((t) => t.item), connections, openapiServices, ...history };
}

export async function bindConnection(
  workspaceId: string,
  actorId: string,
  catalogId: string,
  expectedRevision?: string,
) {
  const targets = catalogFor(workspaceId);
  const target = targets.find((t) => t.item.id === catalogId);
  if (!target?.item.ready)
    throw new ConnectionError(422, 'TARGET_UNAVAILABLE', '当前工作区没有可绑定的此项目标。');
  if (businessAdapter(target.item.adapter)) await requireBusinessManager({workspaceId,actorId});
  if (target.operation && target.revision !== expectedRevision)
    throw new ConnectionError(409, 'CATALOG_CHANGED', '操作定义已更新，请刷新目录后重新选择。');
  return prisma.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<BindingRow[]>`INSERT INTO workbench_connections
      (id, workspace_id, catalog_id, revision, label, adapter, created_by)
      VALUES (${randomUUID()}, ${workspaceId}, ${catalogId}, ${target.revision}, ${target.item.label}, ${target.item.adapter}, ${actorId})
      ON CONFLICT (workspace_id, catalog_id, revision) DO UPDATE SET label = EXCLUDED.label RETURNING ${columns}`;
    await tx.$executeRaw`UPDATE workbench_connections SET enabled = false WHERE workspace_id = ${workspaceId}
      AND catalog_id = ${catalogId} AND revision <> ${target.revision} AND enabled`;
    return viewBinding(row, targets);
  });
}

export async function lockedBinding(tx: Tx, workspaceId: string, connectionId: string) {
  const [row] = await tx.$queryRaw<BindingRow[]>`SELECT ${columns} FROM workbench_connections
    WHERE workspace_id = ${workspaceId} AND id = ${connectionId} FOR UPDATE`;
  if (!row) throw missing();
  return row;
}

export function boundTarget(row: BindingRow, targets: Target[]) {
  const target = targets.find((t) => t.item.id === row.catalog_id && t.revision === row.revision);
  if (!target?.item.ready)
    throw new ConnectionError(409, 'TARGET_UNAVAILABLE', '目标配置已变更或凭据未就绪，请核对目录与绑定。');
  return target;
}

export async function setConnectionEnabled(workspaceId: string, connectionId: string, enabled: boolean, actorId?:string) {
  const targets = catalogFor(workspaceId);
  return prisma.$transaction(async (tx) => {
    const row = await lockedBinding(tx, workspaceId, connectionId);
    if (businessAdapter(row.adapter)) {
      if(!actorId) throw new ConnectionError(403,'MANAGER_REQUIRED','请由空间负责人管理经营工具。');
      await requireBusinessManager({workspaceId,actorId});
    }
    if (enabled) boundTarget(row, targets);
    await tx.$executeRaw`UPDATE workbench_connections SET enabled = ${enabled} WHERE workspace_id = ${workspaceId} AND id = ${connectionId}`;
    return viewBinding({ ...row, enabled }, targets);
  });
}
