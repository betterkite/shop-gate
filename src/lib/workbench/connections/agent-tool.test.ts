import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeBoundReadTool } from './agent-tool';
import { recheckWorkbenchActor, WorkbenchProblem } from '../access';
import { agentReadBindings } from './store';
import { beginBusinessRead, finishBusinessRead, permittedIds } from './business-rules';
import { readConnection } from './runtime';

vi.mock('../access', async (original) => ({
  ...(await original<typeof import('../access')>()),
  recheckWorkbenchActor: vi.fn(),
}));
vi.mock('./business-rules',()=>({assertDispatchGrant:vi.fn(),beginBusinessRead:vi.fn(),finishBusinessRead:vi.fn(),permittedIds:vi.fn()}));
vi.mock('./store', () => ({ agentReadBindings: vi.fn() }));
vi.mock('./runtime', () => ({ readConnection: vi.fn() }));

const enabled = '528b35dc-71c9-40ed-ae3a-080c3d64752a';
const hidden = 'dfb4147d-d695-484d-94e1-d1ce495839b8';
const operation = {
  runId: 'run',
  turn: 1,
  toolCallId: 'call',
  operationId: 'source-op',
  signal: AbortSignal.timeout(10000),
};
const source = (id: string) => ({
  id,
  name: '商品目录',
  catalogId: 'catalog',
  method: 'lookup',
  adapter: 'data' as const,
  arguments: undefined,
});
describe('published Agent source permissions', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(permittedIds).mockResolvedValue([enabled]);
    vi.mocked(beginBusinessRead).mockResolvedValue({mode:'read',id:'receipt-id',revision:1});
    vi.mocked(finishBusinessRead).mockResolvedValue('succeeded');
    vi.mocked(agentReadBindings).mockResolvedValue([source(enabled), source(hidden)]);
  });
  it('lists only selected bindings and carries the read receipt into the answer', async () => {
    const tool = makeBoundReadTool('space', 'owner', [enabled],'assistant',1);
    expect(await tool.execute({ action: 'list' }, operation)).toEqual({
      ok: true,
      data: { sources: [source(enabled)] },
    });
    vi.mocked(readConnection).mockResolvedValue({ text: '成交 8 件' });
    const output = await tool.execute({ action: 'read', id: enabled, input: '周报' }, operation);
    expect(output).toMatchObject({
      ok: true,
      data: { text: '成交 8 件', method: 'lookup', operationId: 'source-op' },
    });
    expect(readConnection).toHaveBeenCalledWith({
      workspaceId: 'space',
      actorId: 'owner',
      connectionId: enabled,
      input: '周报',
      operationId: 'source-op',
      signal: operation.signal,
      checkReadGrant:expect.any(Function),
    });
  });
  it('denies unselected, disabled and revoked sources before calling the adapter', async () => {
    const tool = makeBoundReadTool('space', 'owner', [enabled],'assistant',1);
    const read = (id: string) => tool.execute({ action: 'read', id, input: '周报' }, operation);
    expect(await read(hidden)).toMatchObject({ ok: false });
    vi.mocked(agentReadBindings).mockResolvedValue([]);
    expect(await read(enabled)).toMatchObject({ ok: false });
    vi.mocked(recheckWorkbenchActor).mockRejectedValue(new WorkbenchProblem(403, '运行权限已撤销'));
    expect(await read(enabled)).toMatchObject({ ok: false, error: { message: '运行权限已撤销' } });
    expect(readConnection).not.toHaveBeenCalled();
  });
});
