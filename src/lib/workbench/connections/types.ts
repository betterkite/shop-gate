import type { Parameter } from './openapi-description';
export type Adapter = 'inbox' | 'inbox-search' | 'data' | 'openapi' | 'mcp' | 'webhook' | 'feishu' | 'wxwork' | 'dingtalk';
export type Action = 'read' | 'deliver' | 'discover';
export type Health = 'unchecked' | 'configured' | 'healthy' | 'failed' | 'unknown';

export interface OpenApiDetails {
  serviceId: string;
  path: string;
  revision: string;
  parameters: Pick<Parameter, 'name' | 'location' | 'type' | 'required'>[];
}
export interface OpenApiService { id: string; label: string; diagnostics: string[] }
export interface CatalogItem {
  openapi?: OpenApiDetails;
  id: string;
  label: string;
  adapter: Adapter;
  method: string;
  capability: 'read' | 'deliver';
  ready: boolean;
}
export interface Binding extends CatalogItem {
  catalogId: string;
  name: string;
  enabled: boolean;
  current: boolean;
  health: Health;
  checkedAt: string | null;
}
export type ConnectionFeed = 'inbox' | 'activity';
export type ConnectionCursors = Partial<Record<ConnectionFeed, string>>;
export interface HistoryLinks { previous: string | null; next: string | null }

export function connectionQuery(workspaceId: string, cursors: ConnectionCursors, tab?: ConnectionFeed) {
  const params = new URLSearchParams({ workspace_id: workspaceId });
  if (tab === 'activity') params.set('tab', tab);
  if (cursors.inbox) params.set('inbox_cursor', cursors.inbox);
  if (cursors.activity) params.set('activity_cursor', cursors.activity);
  return params;
}

export interface ConnectionDashboard {
  pagination: Record<ConnectionFeed, HistoryLinks>;
  catalog: CatalogItem[];
  openapiServices: OpenApiService[];
  connections: Binding[];
  inbox: { id: string; text: string; createdAt: string }[];
  activity: { id: string; label: string; kind: Action; status: string; createdAt: string }[];
}
export const adapterLabels: Record<Adapter, string> = {
  inbox: '内部收件箱', 'inbox-search': '内部数据', data: '数据接口', openapi: 'OpenAPI 服务', mcp: 'MCP 工具',
  webhook: '消息接口', feishu: '飞书', wxwork: '企业微信', dingtalk: '钉钉',
};
