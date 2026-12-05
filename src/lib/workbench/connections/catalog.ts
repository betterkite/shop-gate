import { allowedArguments,type Argument } from './mcp-arguments';
import { runnerCatalog, type Runner } from '../environments/registry';
import { braveSearchUrl } from '../research/search';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { inspectDescription, safeField, safeRoute, type ReadOperation } from './openapi-description';
import type { CatalogItem, OpenApiService } from './types';

// These read contracts accept one plain search term. Tool discovery cannot add authority.
const readMethods = ['search_catalog', 'lookup_product', 'search_orders', 'search_tables', 'query_metric', 'temu_daily_report'] as const;
const common = {
  id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  label: z.string().trim().min(1).max(80),
  workspaceIds: z.array(z.string().min(1).max(255)).min(1).max(512),
  endpointRef: z.string().regex(/^SHOPGATE_WB_DEST_[A-Z0-9_]{1,80}$/),
};
const credentialRef = z.string().regex(/^SHOPGATE_WB_TOKEN_[A-Z0-9_]{1,80}$/).optional();
const identityLabel = z.string().trim().min(1).max(64).regex(/^[\p{L}\p{N} _.-]+$/u).optional();
const read = {
  ...common, identityLabel, method: z.enum(readMethods),
  credentialRef,
};
const readGrant = z.strictObject({
  operationId: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/),
  path: z.string().refine(safeRoute),
  label: z.string().trim().min(1).max(80).optional(),
  responseFields: z.array(z.string().refine(safeField)).min(1).max(16),
});
const openapi = z.strictObject({
  ...common, identityLabel, adapter: z.literal('openapi'), capability: z.literal('read'), credentialRef,
  descriptionRef: z.string().regex(/^SHOPGATE_WB_SPEC_[A-Z0-9_]{1,80}$/),
  operations: z.array(readGrant).min(1).max(24).refine(ops => new Set(ops.map(op => op.operationId)).size === ops.length),
});
const manifest = z.array(z.union([
  openapi,
  z.strictObject({...common,identityLabel,adapter:z.literal('mcp'),method:z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,100}$/),credentialRef,
    arguments:allowedArguments}),
  z.strictObject({ ...common, adapter: z.literal('brave-search'), method: z.literal('search_web'), credentialRef: credentialRef.unwrap() }),
  z.strictObject({ ...read, adapter: z.enum(['data', 'mcp']) }),
  z.strictObject({ ...common, credentialRef, adapter: z.literal('webhook') }),
  z.strictObject({ ...common, adapter: z.enum(['wxwork', 'feishu', 'dingtalk']) }),
])).max(128);

export interface Target {
  runner?: Runner;
  arguments?: Argument[];
  operation?: ReadOperation & { responseFields: string[] };
  item: CatalogItem;
  revision: string;
  url?: string;
  token?: string;
}

function fixedUrl(value: string | undefined, adapter: string): string | undefined {
  if (!value || value.length > 4096) return;
  try {
    const u = new URL(value);
    if (adapter === 'brave-search') return u.href === braveSearchUrl ? u.href : undefined;
    const serviceEndpoint = ['data', 'mcp', 'webhook', 'openapi'].includes(adapter);
    const local = ['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname);
    if (u.username || u.password || u.hash || (u.protocol !== 'https:' && !(serviceEndpoint && local && u.protocol === 'http:'))) return;
    if (serviceEndpoint) return u.search ? undefined : u.href;
    if (u.port) return;
    if (adapter === 'feishu' && u.hostname === 'open.feishu.cn' && /^\/open-apis\/bot\/v2\/hook\/[\w-]+$/.test(u.pathname) && !u.search) return u.href;
    const expected = adapter === 'wxwork'
      ? ['qyapi.weixin.qq.com', '/cgi-bin/webhook/send', 'key']
      : ['oapi.dingtalk.com', '/robot/send', 'access_token'];
    if (u.hostname === expected[0] && u.pathname === expected[1] && u.searchParams.size === 1 && u.searchParams.get(expected[2])) return u.href;
  } catch { /* Invalid operator configuration is displayed as unavailable. */ }
}

const builtins: CatalogItem[] = [
  { id: 'inbox', label: '工作区收件箱', adapter: 'inbox', method: 'post_message', capability: 'deliver', ready: true },
  { id: 'inbox-search', label: '收件箱检索', adapter: 'inbox-search', method: 'search_messages', capability: 'read', ready: true },
];

export function resolveCatalog(workspaceId: string, env: Readonly<Record<string, string | undefined>> = process.env) {
  const targets: Target[] = builtins.map(item => ({ item, revision: '1' }));
  const openapiServices: OpenApiService[] = [];
  try { targets.push(...runnerCatalog(workspaceId,env.SHOPGATE_WORKBENCH_RUNNERS)); }
  catch { throw new ConnectionError(503,'CATALOG_INVALID','运行环境配置无效。'); }
  const raw = env.SHOPGATE_WORKBENCH_CONNECTIONS;
  if (!raw) return { targets, openapiServices };
  let rows;
  try {
    if (raw.length > 262144) throw new Error();
    rows = manifest.parse(JSON.parse(raw));
    if (rows.filter(row => row.adapter === 'openapi').length > 8) throw new Error();
  } catch { throw new ConnectionError(503, 'CATALOG_INVALID', '连接目录配置无效，请联系运维人员。'); }
  const ids = new Set(targets.map(t => t.item.id));
  for (const row of rows) {
    if (ids.has(row.id)) throw new ConnectionError(503, 'CATALOG_INVALID', '连接目录标识重复，请联系运维人员。');
    ids.add(row.id);
    if (!row.workspaceIds.includes(workspaceId) && !row.workspaceIds.includes('*')) continue;
    const url = fixedUrl(env[row.endpointRef], row.adapter);
    const tokenRef = 'credentialRef' in row ? row.credentialRef : undefined;
    const token = tokenRef ? env[tokenRef]?.trim() : undefined;
    const method = 'method' in row ? row.method : 'send_text';
    const validToken = !tokenRef || Boolean(token && /^[\x21-\x7e]{1,4096}$/.test(token));
    const identity = 'identityLabel' in row && row.identityLabel ? {identityLabel:row.identityLabel} : {};
    if (row.adapter === 'openapi') {
      const { operations, diagnostics } = inspectDescription(env[row.descriptionRef], row.operations);
      if (!url || !validToken) diagnostics.push('服务地址或访问凭据尚未就绪。');
      openapiServices.push({ id: row.id, label: row.label, diagnostics });
      for (const op of operations) {
        const grant = row.operations.find(g => g.operationId === op.operationId)!;
        const operation = { ...op, responseFields: grant.responseFields };
        const revision = createHash('sha256').update(JSON.stringify([row.endpointRef, url, tokenRef, operation,...(identity.identityLabel?[identity.identityLabel]:[])])).digest('hex');
        const id = 'oa:' + createHash('sha256').update(JSON.stringify([row.id, op.operationId])).digest('hex').slice(0, 40);
        targets.push({ revision, url, token, operation, item: {
          ...identity, id, label: row.label + ' · ' + (grant.label ?? op.operationId), method: op.operationId,
          adapter: 'openapi', capability: 'read', ready: Boolean(url) && validToken,
          openapi: { serviceId: row.id, path: op.path, revision,
            parameters: op.parameters.map(({ name, location, type, required }) => ({ name, location, type, required })) },
        } });
      }
      continue;
    }
    const revision = createHash('sha256').update(JSON.stringify([row.adapter, method, row.endpointRef, url, tokenRef, ...('arguments' in row?[row.arguments]:[]),...(identity.identityLabel?[identity.identityLabel]:[])])).digest('hex');
    targets.push({ ...('arguments' in row && {arguments:row.arguments}), item: { ...identity, id: row.id, label: row.label, adapter: row.adapter, method,
      ...('arguments' in row && {arguments:row.arguments}),
      capability: 'method' in row ? 'read' : 'deliver', ready: Boolean(url) && validToken }, revision, url, token });
  }
  return { targets, openapiServices };
}

export function catalogFor(workspaceId: string, env: Readonly<Record<string, string | undefined>> = process.env) {
  return resolveCatalog(workspaceId, env).targets;
}

export class ConnectionError extends WorkbenchProblem {
  constructor(status: number, readonly code: string, message: string) { super(status, message); }
}
export function deliveryUnknown() {
  return new ConnectionError(409, 'DELIVERY_UNKNOWN', '投递结果待核对。请先在目标渠道核实，本次操作不会自动重发。');
}
