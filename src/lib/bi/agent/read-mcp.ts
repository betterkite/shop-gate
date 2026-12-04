import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, CallToolResultSchema, ListToolsRequestSchema, ToolSchema } from '@modelcontextprotocol/sdk/types.js';
import type { PiAgentTool, PiAgentToolContext } from '@/lib/agent/types';

const readNames = new Set(['query_ledger', 'read_result_page', 'metric_dictionary']);

/** One private MCP connection per worker run. Each invocation gets its operation,
 * session and cancellation context from the worker. Tool arguments carry no authority. */
export async function connectBiAgentReads(runId: string, tools: PiAgentTool[]) {
  const reads = tools.filter(tool => readNames.has(tool.name) && tool.effect === 'read' && !tool.terminal);
  if (tools.some(tool => !reads.includes(tool) && !(tool.name === 'submit_answer' && tool.terminal && tool.effect === 'read')))
    throw new Error('经营助手工具尚未登记。');
  const definitions = reads.map(tool => ToolSchema.parse({ name: tool.name, description: tool.description,
    inputSchema: tool.inputSchema, annotations: { readOnlyHint: true, openWorldHint: false } }));
  const calls = new Map<string, { name: string; context: PiAgentToolContext }>();
  const server = new Server({ name: 'shop-gate-bi-reads', version: '1' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: definitions }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    const key = params._meta?.['shopgate/operation'];
    const call = typeof key === 'string' ? calls.get(key) : undefined;
    const tool = reads.find(item => item.name === params.name);
    if (!call || !tool || call.name !== tool.name || call.context.runId !== runId) throw new Error('取数请求已过期。');
    calls.delete(key as string);
    const signal = AbortSignal.any([extra.signal, call.context.signal]);
    signal.throwIfAborted();
    const result = await tool.execute(params.arguments ?? {}, { ...call.context, signal });
    return { content: [], structuredContent: result, isError: !result.ok };
  });
  const client = new Client({ name: 'shop-gate-bi-worker', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const close = async () => {
    calls.clear();
    await Promise.all([client.close(), server.close()]);
  };
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const offered = new Set((await client.listTools()).tools.map(tool => tool.name));
    const bound = tools.map((tool): PiAgentTool => {
      if (!reads.includes(tool)) return tool;
      if (!offered.has(tool.name)) throw new Error('取数服务没有登记所需工具。');
      return { ...tool, async execute(input, context) {
        context.signal.throwIfAborted();
        if (context.runId !== runId || !input || typeof input !== 'object' || Array.isArray(input))
          return { ok: false, error: { code: 'BI_AGENT_INPUT_INVALID', message: '请检查取数范围和参数。' } };
        const key = randomUUID();
        calls.set(key, { name: tool.name, context });
        try {
          const reply = await client.callTool({ name: tool.name, arguments: input as Record<string, unknown>,
            _meta: { 'shopgate/operation': key } }, CallToolResultSchema, { signal: context.signal, timeout: 180_000 });
          const raw = reply.structuredContent;
          const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : null;
          if (value?.ok === true && Object.hasOwn(value, 'data')) return { ok: true, data: value.data };
          const error = value?.error;
          if (value?.ok === false && error && typeof error === 'object' && 'code' in error && 'message' in error
              && typeof error.code === 'string' && typeof error.message === 'string')
            return { ok: false, error: { code: error.code, message: error.message } };
          throw new Error('取数工具未返回可核对的结果。');
        } finally { calls.delete(key); }
      } };
    });
    return { tools: bound, close };
  } catch (error) { await close(); throw error; }
}
