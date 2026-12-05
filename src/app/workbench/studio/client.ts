export const panel = 'min-w-0 rounded-xl border bg-card p-4 shadow-sm sm:p-5';
export const field = 'w-full rounded-md border bg-background px-3 py-2 text-sm';
export const button =
  'inline-flex min-h-9 items-center justify-center gap-2 rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:opacity-50';
export const primary =
  'inline-flex min-h-9 items-center justify-center gap-2 rounded-md bg-primary px-4 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50';
export const link = 'text-sm font-medium text-primary hover:underline';
export const message = (e: unknown) => (e instanceof Error ? e.message : '操作未完成，请重试。');
export const studioApi = (ws: string, params: Record<string, string> = {}, download = false) =>
  '/api/workbench/studio' +
  (download ? '/download' : '') +
  '?' +
  new URLSearchParams({ workspace_id: ws, ...params });
export async function request<T>(url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    cache: 'no-store',
    credentials: 'same-origin',
    signal,
    ...(body !== undefined && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-shopgate-request': 'same-origin' },
      body: JSON.stringify(body),
    }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result || result.success === false)
    throw new Error(result?.message || result?.error || '请求未完成，请检查权限和当前状态。');
  return result as T;
}
