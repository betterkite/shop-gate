import type { NodeKind, NodeStatus } from '@/lib/workbench/flows/types';

export const kinds: Record<NodeKind, string> = {
  agent: '智能体执行', connector: '连接读取', review: '人工审核', artifact: '最终成果',
};
export const states: Record<NodeStatus, string> = {
  pending: '待执行', running: '执行中', waiting: '待审核', completed: '已完成',
  cancelled: '已取消', failed: '失败', skipped: '已跳过',
};
export const card = 'platform-card space-y-4 p-5';
export const btn = 'inline-flex min-h-9 items-center justify-center rounded-lg border bg-card px-3 py-1.5 text-sm font-medium hover:bg-accent disabled:opacity-50';
export const primary = btn + ' border-primary bg-primary text-primary-foreground hover:bg-primary/90';
export const field = 'mt-1 w-full rounded-lg border border-input bg-background px-3 py-2 text-sm';
export const caption = 'text-sm text-muted-foreground';

export function href(workspaceId: string, params: Record<string, string> = {}) {
  return '/workbench/flows?' + new URLSearchParams({ workspace_id: workspaceId, ...params });
}
export function displayTime(value: string) {
  return new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}
export async function flowApi<T>(workspaceId: string, path: string, method = 'GET', data?: unknown, params: Record<string,string> = {}): Promise<T> {
  const query = new URLSearchParams({ ...params, workspace_id: workspaceId });
  const res = await fetch('/api/workbench/flows' + path + '?' + query, {
    method, cache: 'no-store', credentials: 'same-origin', headers: data ? { 'Content-Type': 'application/json', 'x-shopgate-request': 'same-origin' } : undefined,
    body: data ? JSON.stringify(data) : undefined,
  });
  const payload = await res.json();
  if (!res.ok) throw new Error(payload.message || '请求未完成，请稍后重试');
  return payload;
}
