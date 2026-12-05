import { describe, expect, it, vi } from 'vitest';
import { readRemote, sendRemote } from './adapters';
import { catalogFor } from './catalog';

const config = { id: 'tools', label: '业务检索', workspaceIds: ['team'], adapter: 'mcp', method: 'search_catalog',
  endpointRef: 'SHOPGATE_WB_DEST_CATALOG', credentialRef: 'SHOPGATE_WB_TOKEN_CATALOG' };
function env(row: object) {
  return { SHOPGATE_WORKBENCH_CONNECTIONS: JSON.stringify([row]), SHOPGATE_WB_DEST_CATALOG: 'https://catalog.invalid/tools',
    SHOPGATE_WB_TOKEN_CATALOG: 'fixture-bearer' };
}
const signal = new AbortController().signal;

describe('operator catalog', () => {
  it('limits targets to declared workspaces and publishes only presentation fields', () => {
    const server = env(config);
    expect(catalogFor('account:member', server).map(t => t.item.id)).toEqual(['inbox', 'inbox-search']);
    const [,, target] = catalogFor('team', server);
    expect(target.item.ready).toBe(true);
    expect(JSON.stringify(target.item)).not.toMatch(/fixture-bearer|SHOPGATE_WB|catalog\.invalid/);
    expect(catalogFor('team', { ...server, SHOPGATE_WB_TOKEN_CATALOG: '' })[2].item.ready).toBe(false);
    expect(catalogFor('team', { ...server, SHOPGATE_WB_DEST_CATALOG: 'https://new.invalid/tools' })[2].revision).not.toBe(target.revision);
  });
  it.each([{ method: 'execute' }, { credentialRef: 'DATABASE_URL' }, { endpointRef: 'HOME' }, { url: 'https://other.invalid/' }])(
    'rejects undeclared methods, unrelated env references and extra config fields', overrides => {
      expect(() => catalogFor('team', env({ ...config, ...overrides }))).toThrow('配置无效');
    });
  it.each(['file:///tmp/config', 'http://other.invalid', 'https://u:p@catalog.invalid', 'https://catalog.invalid?q=private'])(
    'rejects unsupported read endpoint %s', url => {
      expect(catalogFor('team', { ...env(config), SHOPGATE_WB_DEST_CATALOG: url })[2].item.ready).toBe(false);
    });
});

describe('declared connector reads', () => {
  it('encodes data input as a single value, forwards cancellation, and filters response secrets', async () => {
    const target = catalogFor('team', env({ ...config, adapter: 'data' }))[2];
    const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ text: '库存 7 fixture-bearer SHOPGATE_WB_DEST_CATALOG' }));
    const input = '库存?q=x&url=https://other.invalid/;';
    expect(await readRemote(target, input, signal, transport)).toBe('库存 7 ［已隐藏］ ［已隐藏］');
    const [url, init] = transport.mock.calls[0];
    expect(new URL(String(url)).origin).toBe('https://catalog.invalid');
    expect([...new URL(String(url)).searchParams]).toEqual([['q', input]]);
    expect(init).toMatchObject({ redirect: 'error', signal, method: 'GET' });
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-bearer');
  });
  it.each([true, false])('discovers the bound tool before invoking it; readOnlyHint=%s', async readOnlyHint => {
    const target = catalogFor('team', env(config))[2];
    const methods: string[] = [];
    const transport = vi.fn<typeof fetch>(async (url, init) => {
      expect(url).toBe(target.url);
      expect(init?.redirect).toBe('error');
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      const req = JSON.parse(String(init?.body));
      methods.push(req.method);
      const reply = (result: object) => Response.json({ jsonrpc: '2.0', id: req.id, result }, { headers: { 'mcp-session-id': 'fixture-session' } });
      if (req.method === 'initialize') return reply({ protocolVersion: '2025-11-25', capabilities: { tools: {} } });
      expect(new Headers(init?.headers).get('mcp-session-id')).toBe('fixture-session');
      if (req.method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (req.method === 'tools/list') return reply({ tools: [{ name: 'unbound_tool' }, {
        name: 'search_catalog', annotations: { readOnlyHint }, inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
      }] });
      expect(req.params).toEqual({ name: 'search_catalog', arguments: { query: '{"method":"unbound_tool"}' } });
      return reply({ content: [{ type: 'text', text: '商品 A' }] });
    });
    const read = readRemote(target, '{"method":"unbound_tool"}', signal, transport);
    if (readOnlyHint) await expect(read).resolves.toBe('商品 A');
    else await expect(read).rejects.toMatchObject({ code: 'METHOD_UNAVAILABLE' });
    expect(methods.includes('tools/call')).toBe(readOnlyHint);
  });
  it('reads only the matching JSON-RPC reply from an open event stream', async () => {
    const target = catalogFor('team', env(config))[2];
    const cancel = vi.fn();
    const transport = vi.fn<typeof fetch>(async (_url, init) => {
      const req = JSON.parse(String(init?.body));
      if (req.method === 'notifications/initialized') return new Response(null, { status: 202 });
      const result = req.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} } } : {
        tools: [{ name: 'search_catalog', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }],
      };
      const stream = new ReadableStream({ start(controller) {
        for (const message of [': heartbeat\r\n\r\n', 'event: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n',
          'event: message\r\ndata: ' + JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\r\n\r', '\n']) {
          controller.enqueue(new TextEncoder().encode(message));
        }
      }, cancel });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    });
    expect(await readRemote(target, undefined, signal, transport)).toBe('search_catalog');
    expect(cancel).toHaveBeenCalledTimes(2);
  });
  it('bounds upstream data and suppresses upstream failure bodies', async () => {
    const target = catalogFor('team', env({ ...config, adapter: 'data' }))[2];
    for (const body of ['x'.repeat(70000), 'fixture-bearer']) {
      await expect(readRemote(target, 'x', signal, async () => new Response(body))).rejects.toMatchObject({ message: '读取服务未返回可用结果。' });
    }
  });
});

describe('bound channel acknowledgements', () => {
  const channels = [
    ['feishu', 'https://open.feishu.cn/open-apis/bot/v2/hook/fixture', { code: 0 }, { msg_type: 'text', content: { text: '库存日报' } }],
    ['wxwork', 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=fixture', { errcode: 0 }, { msgtype: 'text', text: { content: '库存日报' } }],
    ['dingtalk', 'https://oapi.dingtalk.com/robot/send?access_token=fixture', { errcode: 0 }, { msgtype: 'text', text: { content: '库存日报' } }],
  ] as const;
  it.each(channels)('requires a positive protocol acknowledgement from %s', async (adapter, url, ack, payload) => {
    const row = { id: 'channel', label: '运营群', workspaceIds: ['team'], adapter, endpointRef: config.endpointRef };
    const target = catalogFor('team', { ...env(row), SHOPGATE_WB_DEST_CATALOG: url })[2];
    expect(target.item.ready).toBe(true);
    const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json(ack));
    await sendRemote(target, '库存日报', signal, transport, 'fixture-op');
    expect(transport).toHaveBeenCalledWith(url, expect.objectContaining({ redirect: 'error', method: 'POST', body: JSON.stringify(payload), signal }));
    await expect(sendRemote(target, '库存日报', signal, async () => new Response(''), 'fixture-op')).rejects.toMatchObject({ code: 'DELIVERY_UNKNOWN' });
    await expect(sendRemote(target, '库存日报', signal, async () => Response.json({ code: 1, errcode: 1, errmsg: 'fixture-bearer' }), 'fixture-op'))
      .rejects.toMatchObject({ code: 'DELIVERY_REJECTED', message: '渠道拒绝了此次投递。' });
    expect(catalogFor('team', { ...env(row), SHOPGATE_WB_DEST_CATALOG: 'https://wrong.invalid' })[2].item.ready).toBe(false);
  });
});
