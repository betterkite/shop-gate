import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { applicationToken, sendNativeReply, type NativeTarget } from './native-reply';
import { feishu, wxwork } from './__fixtures__/callbacks';
import { nativeReplyFixtures, fixtureSecret } from './__fixtures__/native-replies';

const signal = new AbortController().signal;
function native(provider: 'wxwork' | 'feishu'): NativeTarget {
  const source = provider === 'wxwork' ? wxwork : feishu;
  return {
    provider,
    tenantId: source.tenantId,
    appId: source.appId,
    channelId: randomUUID(),
    revision: 1,
    messageId: provider === 'wxwork' ? '18446744073709551610' : 'om_fixture',
    senderId: 'native-member',
    roomId: provider === 'wxwork' ? 'native-member' : 'oc_fixture',
  };
}
afterEach(() => vi.unstubAllGlobals());

it.each(['feishu', 'wxwork'] as const)(
  'exchanges and reuses a scoped %s app token and recognizes a native receipt',
  async (provider) => {
    const target = native(provider);
    const contract = nativeReplyFixtures[provider];
    const fetcher = vi.fn<typeof fetch>(async (url) => {
      if (String(url) === contract.tokenUrl) return Response.json(contract.tokenResponse);
      if (String(url) === contract.sendUrl) return Response.json(contract.sendResponse);
      throw new Error('Unexpected transport');
    });
    vi.stubGlobal('fetch', fetcher);
    const token = await applicationToken(target, fixtureSecret, signal);
    expect(await applicationToken(target, fixtureSecret, signal)).toBe(token);
    const id = randomUUID();
    const result = await sendNativeReply(target, token, id, '原会话回答', signal);
    expect(result.status).toBe('sent');
    expect(fetcher).toHaveBeenCalledTimes(2);
    const [url, init] = fetcher.mock.calls[1];
    expect(String(url)).toBe(contract.sendUrl);
    expect(init?.redirect).toBe('error');
    expect(JSON.parse(String(init?.body))).toEqual(
      provider === 'feishu'
        ? { msg_type: 'text', uuid: id, content: JSON.stringify({ text: '原会话回答' }) }
        : { msgtype: 'text', agentid: 1000042, touser: 'native-member', text: { content: '原会话回答' } },
    );
    await applicationToken({ ...target, revision: 2 }, fixtureSecret, signal);
    expect(fetcher).toHaveBeenCalledTimes(3);
  },
);

it.each(['@all', '@ALL', 'native-member|other', 'user1,user2', ''])(
  'rejects a non-individual WeCom recipient before contacting the platform',
  async (id) => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    await expect(
      sendNativeReply(
        { ...native('wxwork'), senderId: id, roomId: id },
        'token',
        randomUUID(),
        '回答',
        signal,
      ),
    ).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  },
);

it('rejects a mismatched source room or a Feishu message path before transport', async () => {
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  for (const target of [
    { ...native('wxwork'), roomId: 'another-member' },
    { ...native('feishu'), messageId: '../receive_id' },
  ]) {
    await expect(sendNativeReply(target, 'token', randomUUID(), '回答', signal)).rejects.toThrow();
  }
  expect(fetcher).not.toHaveBeenCalled();
});

it.each([
  ['wxwork', { errcode: 0 }, 'unknown'],
  ['wxwork', { errcode: 0, msgid: 'id', invaliduser: 'native-member' }, 'failed'],
  ['wxwork', { errcode: 0, msgid: 'id', unlicenseduser: 'native-member' }, 'failed'],
  ['wxwork', { errcode: 48002, errmsg: 'not allowed' }, 'failed'],
  ['feishu', { code: 0, data: { message_id: 'om_answer', chat_id: 'oc_other' } }, 'unknown'],
  ['feishu', { code: 0, data: {} }, 'unknown'],
  ['feishu', { code: 230013, msg: 'no permission' }, 'failed'],
] as const)('classifies %s application response %j as %s', async (provider, body, status) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json(body)),
  );
  expect(await sendNativeReply(native(provider), 'token', randomUUID(), '回答', signal)).toEqual({
    status,
    receipt: null,
  });
});

it('keeps an ambiguous server failure unknown and redacts token errors before a send', async () => {
  const fetcher = vi.fn(async () => new Response('service unavailable', { status: 503 }));
  vi.stubGlobal('fetch', fetcher);
  expect(await sendNativeReply(native('feishu'), 'token', randomUUID(), '回答', signal)).toEqual({
    status: 'unknown',
    receipt: null,
  });
  await expect(applicationToken(native('wxwork'), fixtureSecret, signal)).rejects.toThrow(
    '未取得原应用的访问令牌',
  );
  expect(fetcher).toHaveBeenCalledTimes(2);
});
