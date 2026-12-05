import { mcpArguments } from './mcp-arguments';
import { runTable } from '../environments/run';
import { searchWeb } from '../research/search';
import { operationUrl, projectResponse } from './openapi-request';
import { boundedChunks, limitedBody } from './bounded-text';
import { ConnectionError, deliveryUnknown, type Target } from './catalog';

type JsonObject = Record<string, unknown>;
const plain = (value: unknown): JsonObject => value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
const readFailure = () => new ConnectionError(502, 'READ_FAILED', '读取服务未返回可用结果。');
const unsupported = () => new ConnectionError(422, 'METHOD_UNAVAILABLE', '服务未声明绑定的只读方法或查询参数不匹配。');

function redactKnownCredentials(value: string, target: Target) {
  let text = value;
  for (const secret of [target.token, target.url]) {
    if (secret) text = text.replaceAll(secret, '［已隐藏］');
  }
  return text.replace(/SHOPGATE_WB_(?:TOKEN|DEST|SPEC)_[A-Z0-9_]+/g, '［已隐藏］');
}

function boundedResult(text: string) {
  if (!text.trim() || text.includes('\0') || Buffer.byteLength(text) > 32768) throw readFailure();
  return text;
}

function safeResult(value: string, target: Target) {
  return boundedResult(redactKnownCredentials(value, target));
}

function requestHeaders(target: Target) {
  const headers = new Headers();
  if (target.token) headers.set('Authorization', 'Bearer ' + target.token);
  return headers;
}

async function mcpReply(response: Response, id: number) {
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (type === 'application/json') return plain(JSON.parse(await limitedBody(response)));
  if (type !== 'text/event-stream') {
    await response.body?.cancel();
    throw readFailure();
  }
  let partial = '';
  let data: string[] = [];
  // Stop at our reply even if the server leaves the SSE stream open.
  for await (const chunk of boundedChunks(response)) {
    const lines = (partial + chunk).split('\n');
    partial = lines.pop()!;
    for (const raw of lines) {
      const line = raw.replace(/\r$/, '');
      if (!line && data.length) {
        const reply = plain(JSON.parse(data.join('\n')));
        if (reply.id === id && ('result' in reply || 'error' in reply)) return reply;
        data = [];
      } else if (line.startsWith('data:')) {
        const value = line.slice(5).replace(/^ /, '');
        if (value || data.length) data.push(value);
      }
    }
  }
  throw readFailure();
}

// Streamable HTTP. Only protocol negotiation, tool discovery
// and the single operator-bound read method can reach the configured endpoint.
async function mcpRead(target: Target, input: string | undefined, signal: AbortSignal, transport: typeof fetch) {
  const headers = requestHeaders(target);
  headers.set('Content-Type', 'application/json');
  headers.set('Accept', 'application/json, text/event-stream');
  let sequence = 0;
  const endpoint = target.url!;
  async function rpc(method: string, params?: JsonObject, notification = false) {
    const id = notification ? undefined : ++sequence;
    const response = await transport(endpoint, {
      method: 'POST', signal, redirect: 'error', cache: 'no-store', headers,
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    if (method === 'initialize') {
      const session = response.headers.get('mcp-session-id');
      if (session) {
        if (!/^[!-~]{1,256}$/.test(session)) throw readFailure();
        headers.set('mcp-session-id', session);
      }
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw readFailure();
    }
    if (id === undefined) {
      await response.body?.cancel();
      return {};
    }
    const reply = await mcpReply(response, id);
    if (reply.jsonrpc !== '2.0' || reply.id !== id || reply.error || !reply.result) throw readFailure();
    return plain(reply.result);
  }

  try {
    const hello = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'shop-gate', version: '1' } });
    if (!['2025-11-25', '2025-06-18', '2025-03-26'].includes(String(hello.protocolVersion)) || !plain(hello.capabilities).tools) throw unsupported();
    headers.set('mcp-protocol-version', String(hello.protocolVersion));
    await rpc('notifications/initialized', undefined, true);
    let cursor: string | undefined;
    let found: JsonObject | undefined;
    for (let page = 0; page < 8; page++) {
      const listing = await rpc('tools/list', cursor ? { cursor } : {});
      if (!Array.isArray(listing.tools)) throw unsupported();
      found = listing.tools.map(plain).find(tool => tool.name === target.item.method);
      if (found || !listing.nextCursor) break;
      if (typeof listing.nextCursor !== 'string' || listing.nextCursor.length > 512) throw unsupported();
      cursor = listing.nextCursor;
    }
    const schema = plain(found?.inputSchema);
    const annotations = plain(found?.annotations);
    if (annotations.readOnlyHint !== true || annotations.destructiveHint === true || schema.type !== 'object') throw unsupported();
    let args: Record<string,unknown> | undefined;
    if (target.arguments) {
      args=mcpArguments(target.arguments,schema,input);
    } else {
      if (plain(plain(schema.properties).query).type !== 'string' ||
          (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some(key => key !== 'query')))) throw unsupported();
      args=input===undefined?undefined:{query:input};
    }
    if (input === undefined) return target.item.method;
    const result = await rpc('tools/call', { name: target.item.method, arguments: args });
    if (!result.isError && result.structuredContent && target.arguments) return safeResult(JSON.stringify(result.structuredContent),target);
    if (result.isError || !Array.isArray(result.content)) throw readFailure();
    return safeResult(result.content.map(plain).filter(block => block.type === 'text' && typeof block.text === 'string')
      .map(block => block.text).join('\n'), target);
  } finally {
    if (headers.has('mcp-session-id')) {
      // Termination has no effect on the outcome of the read.
      await transport(endpoint, { method: 'DELETE', headers, signal: AbortSignal.timeout(1200), redirect: 'error' })
        .then(response => response.body?.cancel()).catch(() => undefined);
    }
  }
}

// Capture the validated URL before the operation claim commits. Callers cannot supply a destination.
export function prepareRemoteRead(target: Target, input: string | undefined) {
  const openapiUrl = target.operation && input !== undefined ? operationUrl(target.url!, target.operation, input) : undefined;
  return (signal: AbortSignal, transport: typeof fetch) => readPrepared(target, input, signal, transport, openapiUrl);
}

export async function readRemote(target: Target, input: string | undefined, signal: AbortSignal, transport: typeof fetch) {
  return prepareRemoteRead(target, input)(signal, transport);
}

async function readPrepared(target: Target, input: string | undefined, signal: AbortSignal, transport: typeof fetch, openapiUrl?: URL) {
  try {
    if (target.item.adapter === 'table-runner' && target.runner) {
      return input === undefined ? target.item.method : await runTable(target.runner,input,signal);
    }
    if (target.item.adapter === 'brave-search') {
      if (input === undefined) return target.item.method;
      return safeResult(await searchWeb(target, input, signal, transport), target);
    }
    if (target.item.adapter === 'mcp') return await mcpRead(target, input, signal, transport);
    const operation = target.operation;
    if (target.item.adapter !== 'data' && !openapiUrl) throw unsupported();
    const url = openapiUrl ?? new URL(target.url!);
    if (!operation && input !== undefined) url.searchParams.set('q', input);
    const response = await transport(url, { method: input === undefined ? 'HEAD' : 'GET',
      signal, headers: requestHeaders(target), redirect: 'error', cache: 'no-store' });
    const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (!response.ok || (operation && (response.status !== 200 || mime !== 'application/json'))) {
      await response.body?.cancel();
      throw readFailure();
    }
    const body = await limitedBody(response);
    if (input === undefined) return target.item.method;
    if (operation) return boundedResult(projectResponse(body, operation.responseFields, value => redactKnownCredentials(value, target)));
    // Data endpoints return a single textual result inside a JSON envelope.
    const result = plain(JSON.parse(body));
    if (typeof result.text !== 'string') throw readFailure();
    return safeResult(result.text, target);
  } catch (error) {
    throw error instanceof ConnectionError ? error : readFailure();
  }
}

export async function sendRemote(target: Target, text: string, signal: AbortSignal, transport: typeof fetch, receiptId: string) {
  const adapter = target.item.adapter;
  if (!['webhook', 'feishu', 'dingtalk', 'wxwork'].includes(adapter)) throw unsupported();
  const body = adapter === 'webhook' ? { text } : adapter === 'feishu' ? { msg_type: 'text', content: { text } }
    : { msgtype: 'text', text: { content: text } };
  const headers = requestHeaders(target);
  headers.set('Content-Type', 'application/json');
  if (adapter === 'webhook') headers.set('Idempotency-Key', receiptId);
  try {
    const response = await transport(target.url!, { method: 'POST', signal, redirect: 'error', cache: 'no-store',
      headers, body: JSON.stringify(body) });
    const raw = await limitedBody(response, 8192);
    const ack = plain(JSON.parse(raw));
    if (response.status >= 500) throw deliveryUnknown();
    if (adapter === 'webhook') {
      if (response.ok && ack.accepted === true) return;
      if (ack.accepted === false) throw new ConnectionError(422, 'DELIVERY_REJECTED', '渠道拒绝了此次投递。');
      throw deliveryUnknown();
    }
    const code = adapter === 'feishu' ? (ack.code ?? ack.StatusCode) : ack.errcode;
    if (typeof code === 'number' && code !== 0) throw new ConnectionError(422, 'DELIVERY_REJECTED', '渠道拒绝了此次投递。');
    if (!response.ok || code !== 0) throw deliveryUnknown();
  } catch (error) {
    if (error instanceof ConnectionError && error.code === 'DELIVERY_REJECTED') throw error;
    throw deliveryUnknown();
  }
}
