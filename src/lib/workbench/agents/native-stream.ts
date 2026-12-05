import { z } from 'zod';
import type { PiAgentModelEvent } from '@/lib/agent/types';
import { boundedChunks } from '@/lib/workbench/connections/bounded-text';
import { limits } from './contracts';
import {
  anthropicEvents,
  anthropicUsage,
  responsesEvents,
  wireResponse,
  type WireResponse,
} from './protocols';

async function* packets(response: Response) {
  let buffer = '';
  for await (const chunk of boundedChunks(response, 512 * 1024)) {
    buffer += chunk;
    for (;;) {
      const boundary = /\r?\n\r?\n/.exec(buffer);
      if (!boundary) break;
      const frame = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary[0].length);
      const data = frame
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n');
      if (data && data !== '[DONE]') yield wireResponse.parse(JSON.parse(data));
    }
  }
  if (buffer.trim()) throw new Error('Incomplete model stream frame');
}

const id = z.string().min(1).max(191);
const text = z.string().max(limits.output);
function start(raw: WireResponse): PiAgentModelEvent {
  return { type: 'response_start', responseId: id.parse(raw.id), model: id.parse(raw.model) };
}

export function publicSummary(raw: WireResponse) {
  const parts: string[] = [];
  if (Array.isArray(raw.output))
    for (const item of raw.output) {
      if (item?.type !== 'reasoning' || !Array.isArray(item.summary)) continue;
      for (const part of item.summary)
        if (part?.type === 'summary_text' && typeof part.text === 'string') parts.push(part.text);
    }
  return parts.join('\n').replaceAll('\0', '').toWellFormed().slice(0, 2000).toWellFormed();
}

// The terminal response is authoritative for tools, metering and continuation history.
// Check the entire streamed text prefix before exposing a tool call to the engine.
function* finish(
  raw: WireResponse,
  anthropic: boolean,
  streamed: string,
  began: boolean,
): Generator<PiAgentModelEvent> {
  const events: PiAgentModelEvent[] = [];
  for (const event of anthropic ? anthropicEvents(raw) : responsesEvents(raw)) {
    if (event.type === 'usage' || (event.type === 'response_start' && !began)) yield event;
    else if (event.type !== 'response_start') events.push(event);
  }
  const final = events.flatMap((e) => (e.type === 'text_delta' ? [e.delta] : [])).join('');
  if (!(raw.status === 'incomplete' || raw.status === 'failed') && !final.startsWith(streamed))
    throw new Error('Model stream text changed');
  if (final.length > streamed.length) yield { type: 'text_delta', delta: final.slice(streamed.length) };
  for (const e of events) if (e.type !== 'text_delta') yield e;
}

type Observed = (raw: WireResponse) => Promise<void> | void;
export async function* responsesStream(
  response: Response,
  observed: Observed,
): AsyncGenerator<PiAgentModelEvent> {
  let streamed = '',
    responseId = '';
  for await (const packet of packets(response)) {
    if (packet.type === 'error') throw new Error('Responses stream failed');
    if (packet.type === 'response.created') {
      if (responseId) throw new Error('Duplicate model stream');
      const raw = wireResponse.parse(packet.response);
      responseId = id.parse(raw.id);
      yield start(raw);
    } else if (packet.type === 'response.output_text.delta') {
      const delta = text.parse(packet.delta);
      if (!responseId || streamed.length + delta.length > limits.output)
        throw new Error('Invalid model stream text');
      streamed += delta;
      yield { type: 'text_delta', delta };
    } else if (
      ['response.completed', 'response.incomplete', 'response.failed'].includes(String(packet.type))
    ) {
      const raw = wireResponse.parse(packet.response);
      if (responseId && responseId !== raw.id) throw new Error('Model stream id changed');
      yield* finish(raw, false, streamed, Boolean(responseId));
      await observed(raw);
      return;
    }
  }
  throw new Error('Responses stream ended before completion');
}

export async function* anthropicStream(
  response: Response,
  observed: Observed,
): AsyncGenerator<PiAgentModelEvent> {
  let raw: WireResponse | undefined,
    streamed = '',
    usage: WireResponse = {},
    active: WireResponse | undefined,
    argumentsJson = '';
  const blocks: WireResponse[] = [];
  for await (const p of packets(response)) {
    if (p.type === 'error') throw new Error('Messages stream failed');
    if (p.type === 'ping') continue;
    if (p.type === 'message_start') {
      if (raw) throw new Error('Duplicate model stream');
      raw = wireResponse.parse(p.message);
      usage = wireResponse.parse(raw.usage);
      yield start(raw);
      yield { type: 'usage', usage: anthropicUsage(usage) };
      continue;
    }
    if (!raw) throw new Error('Missing model stream start');
    if (p.type === 'content_block_start') {
      if (active || p.index !== blocks.length || blocks.length >= 64)
        throw new Error('Invalid content block index');
      active = wireResponse.parse(p.content_block);
      blocks.push(active);
      argumentsJson = '';
      if (active.type === 'text' && active.text) {
        const delta = text.parse(active.text);
        if (streamed.length + delta.length > limits.output) throw new Error('Model text too long');
        streamed += delta;
        yield { type: 'text_delta', delta };
      }
    } else if (p.type === 'content_block_delta') {
      if (!active || p.index !== blocks.length - 1) throw new Error('Invalid delta index');
      const d = wireResponse.parse(p.delta);
      if (active.type === 'text' && d.type === 'text_delta') {
        const delta = text.parse(d.text);
        if (streamed.length + delta.length > limits.output) throw new Error('Model text too long');
        active.text = String(active.text ?? '') + delta;
        streamed += delta;
        yield { type: 'text_delta', delta };
      } else if (active.type === 'tool_use' && d.type === 'input_json_delta') {
        argumentsJson += z.string().parse(d.partial_json);
        if (argumentsJson.length > limits.imageToolArgumentChars) throw new Error('Tool arguments too long');
      } else if (
        active.type === 'thinking' &&
        (d.type === 'thinking_delta' || d.type === 'signature_delta')
      ) {
        const key = d.type === 'thinking_delta' ? 'thinking' : 'signature';
        active[key] = String(active[key] ?? '') + z.string().parse(d[key]);
      } else throw new Error('Unsupported Messages delta');
    } else if (p.type === 'content_block_stop') {
      if (!active || p.index !== blocks.length - 1) throw new Error('Invalid content block stop');
      if (active.type === 'tool_use' && argumentsJson)
        active.input = wireResponse.parse(JSON.parse(argumentsJson));
      active = undefined;
    } else if (p.type === 'message_delta') {
      if (active) throw new Error('Open content block');
      const delta = wireResponse.parse(p.delta);
      raw.stop_reason = delta.stop_reason;
      usage = { ...usage, ...wireResponse.parse(p.usage) };
      yield { type: 'usage', usage: anthropicUsage(usage) };
    } else if (p.type === 'message_stop') {
      if (active || !raw.stop_reason) throw new Error('Incomplete Messages stream');
      raw.content = blocks;
      raw.usage = usage;
      yield* finish(raw, true, streamed, true);
      await observed(raw);
      return;
    }
  }
  throw new Error('Messages stream ended before completion');
}
