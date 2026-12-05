import { z } from 'zod';
import type {
  PiAgentModelEvent,
  PiAgentModelRequest,
  PiAgentTokenUsage,
  PiAgentFinishReason,
} from '@/lib/agent/types';
import { requestThumbnails } from './vision-input';
import { limits } from './contracts';

const record = z.record(z.string(), z.unknown());
const objects = z.array(record);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const toolId = z.string().min(1).max(191);
const toolName = z.string().regex(/^[\w-]{1,64}$/);
const content = z.string().max(limits.output);
export type WireResponse = z.infer<typeof record>;
export const wireResponse = record;

function argsObject(args: string) {
  return record.parse(JSON.parse(z.string().max(limits.imageToolArgumentChars).parse(args)));
}

type History = ReadonlyMap<string, WireResponse[]>;
function savedBlocks(msg: PiAgentModelRequest['messages'][number], history?: History) {
  const id = msg.role === 'assistant' && msg.toolCalls?.[0]?.id;
  return id ? history?.get(id) : undefined;
}

export function responsesBody(req: PiAgentModelRequest, model: string, history?: History) {
  const input: WireResponse[] = [];
  const instructions: string[] = [];
  const images = requestThumbnails(req);
  const imageMessage = req.messages.find(msg => msg.role === 'user');
  for (const msg of req.messages) {
    const prior = savedBlocks(msg, history);
    if (prior) {
      input.push(...prior);
      continue;
    }
    if (msg.role === 'system') instructions.push(msg.content);
    else if (msg.role === 'tool')
      input.push({ type: 'function_call_output', call_id: msg.toolCallId, output: msg.content });
    else {
      if (msg === imageMessage && images.length) {
        const content: WireResponse[] = [{ type:'input_text', text:msg.content }];
        for (const image of images) content.push({ type:'input_text', text:'参考图 ' + image.id },
          { type:'input_image', image_url:'data:image/jpeg;base64,' + image.jpeg, detail:'low' });
        input.push({role:'user',content});
      } else if (msg.content) input.push({ role: msg.role, content: msg.content });
      if (msg.role === 'assistant')
        for (const call of msg.toolCalls ?? []) {
          input.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: call.arguments });
        }
    }
  }
  const choice = req.toolChoice;
  return {
    model,
    store: false,
    include: ['reasoning.encrypted_content'],
    reasoning: req.reasoning?.enabled
      ? { effort: req.reasoning.effort, ...(req.metadata?.privateChatStream === true && { summary: 'auto' }) }
      : undefined,
    instructions: instructions.join('\n\n'),
    input,
    max_output_tokens: req.maxTokens,
    temperature: req.temperature,
    tools: req.tools?.map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
      strict: false,
    })),
    tool_choice: typeof choice === 'object' ? { type: 'function', name: choice.name } : choice,
  };
}

export function anthropicBody(req: PiAgentModelRequest, model: string, history?: History) {
  const messages: { role: 'user' | 'assistant'; content: WireResponse[] }[] = [];
  const system: string[] = [];
  const images = requestThumbnails(req);
  const imageMessage = req.messages.find(msg => msg.role === 'user');
  for (const msg of req.messages) {
    if (msg.role === 'system') {
      system.push(msg.content);
      continue;
    }
    const role = msg.role === 'tool' ? 'user' : msg.role;
    const blocks: WireResponse[] = [];
    const prior = savedBlocks(msg, history);
    if (prior) blocks.push(...prior);
    else if (msg.role === 'tool')
      blocks.push({ type: 'tool_result', tool_use_id: msg.toolCallId, content: msg.content });
    else {
      if (msg.content) blocks.push({ type: 'text', text: msg.content });
      if (msg === imageMessage) {
        for (const image of images) blocks.push({ type:'text', text:'参考图 ' + image.id },
          { type:'image', source:{type:'base64',media_type:'image/jpeg',data:image.jpeg} });
      }
      if (msg.role === 'assistant')
        for (const call of msg.toolCalls ?? []) {
          blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: argsObject(call.arguments) });
        }
    }
    const last = messages.at(-1);
    if (last?.role === role) last.content.push(...blocks);
    else messages.push({ role, content: blocks });
  }
  const choice = req.toolChoice;
  return {
    model,
    thinking: req.reasoning?.enabled ? { type: 'adaptive' } : undefined,
    output_config: req.reasoning?.enabled ? { effort: req.reasoning.effort } : undefined,
    system: system.join('\n\n'),
    messages,
    max_tokens: req.maxTokens,
    temperature: req.temperature,
    tools: req.tools?.length
      ? req.tools.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.inputSchema,
        }))
      : undefined,
    tool_choice:
      typeof choice === 'object'
        ? { type: 'tool', name: choice.name }
        : choice
          ? { type: choice === 'required' ? 'any' : choice }
          : undefined,
  };
}

function responsesUsage(raw: unknown): PiAgentTokenUsage {
  const u = z
    .object({
      input_tokens: count,
      output_tokens: count,
      total_tokens: count,
      input_tokens_details: z.object({ cached_tokens: count.optional() }).nullish(),
      output_tokens_details: z.object({ reasoning_tokens: count.optional() }).nullish(),
    })
    .parse(raw);
  const cached = u.input_tokens_details?.cached_tokens;
  const reasoning = u.output_tokens_details?.reasoning_tokens;
  if (
    u.input_tokens + u.output_tokens !== u.total_tokens ||
    (cached ?? 0) > u.input_tokens ||
    (reasoning ?? 0) > u.output_tokens
  )
    throw new Error('Inconsistent Responses usage');
  return {
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    totalTokens: u.total_tokens,
    ...(cached !== undefined && { cachedInputTokens: cached, cacheMissInputTokens: u.input_tokens - cached }),
    ...(reasoning !== undefined && { reasoningTokens: reasoning }),
  };
}

export function anthropicUsage(raw: unknown): PiAgentTokenUsage & { cacheWriteInputTokens?: number } {
  const u = z
    .object({
      input_tokens: count,
      output_tokens: count,
      cache_read_input_tokens: count.nullish(),
      cache_creation_input_tokens: count.nullish(),
    })
    .parse(raw);
  const missed = u.input_tokens + (u.cache_creation_input_tokens ?? 0);
  const input = missed + (u.cache_read_input_tokens ?? 0);
  return {
    inputTokens: input,
    outputTokens: u.output_tokens,
    totalTokens: count.parse(input + u.output_tokens),
    ...(u.cache_creation_input_tokens != null && { cacheWriteInputTokens: u.cache_creation_input_tokens }),
    ...(u.cache_read_input_tokens != null && {
      cachedInputTokens: u.cache_read_input_tokens,
      cacheMissInputTokens: missed,
    }),
  };
}

function toolEvent(index: number, id: unknown, name: unknown, args: string): PiAgentModelEvent {
  if (index >= 2) throw new Error('Too many tool calls');
  argsObject(args);
  return {
    type: 'tool_call_delta',
    index,
    id: toolId.parse(id),
    nameDelta: toolName.parse(name),
    argumentsDelta: args,
  };
}

// Usage precedes content validation so even a malformed reply can settle its reported cost.
export function* responsesEvents(raw: WireResponse): Generator<PiAgentModelEvent> {
  yield { type: 'response_start', responseId: toolId.parse(raw.id), model: z.string().parse(raw.model) };
  yield { type: 'usage', usage: responsesUsage(raw.usage) };
  if (raw.status !== 'completed') {
    const length =
      raw.status === 'incomplete' &&
      record.safeParse(raw.incomplete_details).data?.reason === 'max_output_tokens';
    yield { type: 'finish', reason: length ? 'length' : 'other' };
    return;
  }
  let calls = 0;
  let textLength = 0;
  for (const item of objects.parse(raw.output)) {
    if (item.type === 'function_call') {
      yield toolEvent(calls++, item.call_id, item.name, z.string().parse(item.arguments));
    } else if (item.type === 'message' && item.role === 'assistant') {
      for (const block of objects.parse(item.content)) {
        if (block.type === 'refusal') {
          yield { type: 'finish', reason: 'content_filter' };
          return;
        }
        if (block.type !== 'output_text') throw new Error('Unsupported Responses content');
        const delta = content.parse(block.text);
        if ((textLength += delta.length) > limits.output) throw new Error('Response text too large');
        yield { type: 'text_delta', delta };
      }
    } else if (item.type !== 'reasoning') throw new Error('Unsupported Responses item');
  }
  yield { type: 'finish', reason: calls ? 'tool_calls' : 'stop' };
}

export function* anthropicEvents(raw: WireResponse): Generator<PiAgentModelEvent> {
  yield { type: 'response_start', responseId: toolId.parse(raw.id), model: z.string().parse(raw.model) };
  yield { type: 'usage', usage: anthropicUsage(raw.usage) };
  if (raw.type !== 'message' || raw.role !== 'assistant') throw new Error('Invalid Messages response');
  let calls = 0;
  let textLength = 0;
  for (const block of objects.parse(raw.content)) {
    if (block.type === 'tool_use')
      yield toolEvent(calls++, block.id, block.name, JSON.stringify(record.parse(block.input)));
    else if (block.type === 'text') {
      const delta = content.parse(block.text);
      if ((textLength += delta.length) > limits.output) throw new Error('Response text too large');
      yield { type: 'text_delta', delta };
    } else if (block.type !== 'thinking' && block.type !== 'redacted_thinking')
      throw new Error('Unsupported Messages block');
  }
  let reason: PiAgentFinishReason = 'other';
  if (raw.stop_reason === 'max_tokens') reason = 'length';
  else if (raw.stop_reason === 'tool_use' && calls) reason = 'tool_calls';
  else if ((raw.stop_reason === 'end_turn' || raw.stop_reason === 'stop_sequence') && !calls) reason = 'stop';
  yield { type: 'finish', reason };
}
