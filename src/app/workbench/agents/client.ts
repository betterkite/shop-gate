export const field =
  'mt-1 w-full rounded-lg border bg-background px-3 py-2 text-sm font-normal text-foreground';
export const secondary =
  'rounded-lg border bg-card px-3 py-2 text-sm font-medium hover:bg-accent disabled:opacity-50';
export const primary =
  'rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50';

export class AgentRequestError extends Error {
  constructor(
    message: string,
    readonly operationFinal: boolean,
  ) {
    super(message);
  }
}

export async function agentRequest<T>(
  workspaceId: string,
  path: string,
  method: string,
  body: unknown,
): Promise<T> {
  const response = await fetch(
    '/api/workbench/agents' + path + '?' + new URLSearchParams({ workspace_id: workspaceId }),
    {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
    },
  );
  const data = await response.json();
  if (!response.ok)
    throw new AgentRequestError(
      data.message || '提交失败，请重新载入后查看。',
      response.headers.get('X-Agent-Operation') === 'final',
    );
  return data as T;
}
