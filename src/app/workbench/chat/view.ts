export const panel = 'rounded-xl border bg-card p-4 shadow-sm sm:p-5';
export const button =
  'inline-flex min-h-9 items-center justify-center gap-2 rounded-lg border px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:opacity-50';
export const primary =
  'inline-flex min-h-9 items-center justify-center gap-2 rounded-lg bg-primary px-4 py-1.5 text-sm font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50';
export const field = 'mt-1.5 w-full rounded-lg border bg-background px-3 py-2 text-sm';
export const muted = 'text-sm text-muted-foreground';
export const chatHref = (ws: string, params: Record<string, string> = {}) =>
  '/workbench/chat?' + new URLSearchParams({ ...params, workspace_id: ws });
export const apiHref = (ws: string, params: Record<string, string> = {}) =>
  '/api/workbench/chat?' + new URLSearchParams({ ...params, workspace_id: ws });

export async function request<T>(ws: string, data?: object, params?: Record<string, string>): Promise<T> {
  const res = await fetch(apiHref(ws, params), {
    cache: 'no-store',
    credentials: 'same-origin',
    ...(data && {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shopgate-request': 'same-origin' },
      body: JSON.stringify(data),
    }),
  });
  const result = await res.json();
  if (!res.ok) throw new Error(result.message || '请求未完成，请重试。');
  return result;
}
