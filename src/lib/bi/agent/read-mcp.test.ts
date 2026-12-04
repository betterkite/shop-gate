import { describe, expect, it, vi } from 'vitest';
import type { PiAgentTool, PiAgentToolContext } from '@/lib/agent/types';
import { connectBiAgentReads } from './read-mcp';

const context = (): PiAgentToolContext => ({ runId: 'r1', turn: 1, operationId: 'op1', toolCallId: 'call1',
  signal: new AbortController().signal });
const ledger: PiAgentTool = { name: 'query_ledger', description: 'Read ledger', effect: 'read',
  inputSchema: { type: 'object' }, execute: () => ({ ok: true, data: { total: 0 } }) };

describe('private BI MCP reads', () => {
  it('binds operations to the active run and cancels before reading', async () => {
    const execute = vi.fn(ledger.execute);
    const connection = await connectBiAgentReads('r1', [{ ...ledger, execute }]);
    try {
      const tool = connection.tools[0];
      expect(await tool.execute({}, { ...context(), runId: 'other' })).toMatchObject({ ok: false });
      await expect(tool.execute({}, { ...context(), signal: AbortSignal.abort() })).rejects.toThrow();
      expect(execute).not.toHaveBeenCalled();
      expect(await tool.execute({}, context())).toEqual({ ok: true, data: { total: 0 } });
      expect(execute.mock.calls[0][1]).toMatchObject({ runId: 'r1', operationId: 'op1' });
    } finally { await connection.close(); }
  });
  it('rejects unregistered tools and changed effects', async () => {
    await expect(connectBiAgentReads('r1', [{ ...ledger, name: 'other' }])).rejects.toThrow('未登记');
    await expect(connectBiAgentReads('r1', [{ ...ledger, effect: 'external_write' }])).rejects.toThrow('未登记');
  });
});
