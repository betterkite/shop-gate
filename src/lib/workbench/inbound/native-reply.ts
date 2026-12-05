import { z } from 'zod';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { limitedBody } from '@/lib/workbench/connections/bounded-text';
import type { Provider } from './contracts';
import { feishuMessageId, wecomAgentId, wecomDirectUser } from './native-address';

const feishuApi = 'https://open.feishu.cn/open-apis';
const wecomApi = 'https://qyapi.weixin.qq.com/cgi-bin';
const http = { redirect: 'error', cache: 'no-store', credentials: 'omit' } as const;
const json = { 'Content-Type': 'application/json; charset=utf-8' };
const tokenValue = z.string().regex(/^[\x21-\x7e]{1,4096}$/);
const receipt = z.string().regex(/^[\x21-\x7e]{1,256}$/);
const cached = new Map<string, { token: string; until: number }>();

interface App {
  channelId: string;
  revision: number;
  provider: Provider;
  tenantId: string;
  appId: string;
}
export interface NativeTarget extends App {
  messageId: string;
  senderId: string;
  roomId: string;
}
export function assertNativeTarget(target: NativeTarget) {
  if (target.provider === 'wxwork') {
    if (!wecomAgentId(target.appId) || target.roomId !== target.senderId || !wecomDirectUser(target.senderId))
      throw new WorkbenchProblem(403, '企业微信回信需要原应用及单个已绑定的发送人。');
  } else if (!feishuMessageId.test(target.messageId)) {
    throw new WorkbenchProblem(422, '飞书原消息编号无效。');
  }
}

export async function applicationToken(app: App, secret: string, signal: AbortSignal): Promise<string> {
  const key = app.channelId + '/' + app.revision;
  const active = cached.get(key);
  if (active && active.until > Date.now()) return active.token;
  try {
    const feishu = app.provider === 'feishu';
    const url = new URL(
      feishu ? feishuApi + '/auth/v3/tenant_access_token/internal' : wecomApi + '/gettoken',
    );
    if (!feishu) {
      url.searchParams.set('corpid', app.tenantId);
      url.searchParams.set('corpsecret', secret);
    }
    const res = await fetch(url, {
      ...http,
      signal,
      ...(feishu
        ? { method: 'POST', headers: json, body: JSON.stringify({ app_id: app.appId, app_secret: secret }) }
        : { method: 'GET' }),
    });
    if (!res.ok) throw new Error();
    const data = JSON.parse(await limitedBody(res, 16384));
    if ((feishu ? data.code : data.errcode) !== 0) throw new Error();
    const token = tokenValue.parse(feishu ? data.tenant_access_token : data.access_token);
    const ttl = feishu ? data.expire : data.expires_in;
    if (Number.isInteger(ttl) && ttl > 120) {
      if (cached.size >= 256) cached.delete(cached.keys().next().value!);
      cached.set(key, { token, until: Date.now() + 1000 * (Math.min(7200, ttl) - 120) });
    }
    return token;
  } catch {
    throw new WorkbenchProblem(503, '未取得原应用的访问令牌，请核对应用凭据和服务端网络。');
  }
}

export type NativeResult =
  | { status: 'sent'; receipt: string }
  | { status: 'unknown' | 'failed'; receipt: null };
export async function sendNativeReply(
  target: NativeTarget,
  token: string,
  id: string,
  text: string,
  signal: AbortSignal,
): Promise<NativeResult> {
  assertNativeTarget(target);
  const feishu = target.provider === 'feishu';
  const url = new URL(
    feishu
      ? feishuApi + '/im/v1/messages/' + encodeURIComponent(target.messageId) + '/reply'
      : wecomApi + '/message/send',
  );
  if (!feishu) url.searchParams.set('access_token', token);
  const headers = feishu ? { ...json, Authorization: 'Bearer ' + token } : json;
  const body = feishu
    ? { msg_type: 'text', content: JSON.stringify({ text }), uuid: id }
    : { touser: target.senderId, agentid: Number(target.appId), msgtype: 'text', text: { content: text } };
  try {
    const res = await fetch(url, { ...http, method: 'POST', signal, headers, body: JSON.stringify(body) });
    if (res.status >= 500) return { status: 'unknown', receipt: null };
    const data = JSON.parse(await limitedBody(res, 65536));
    const code = feishu ? data.code : data.errcode;
    if (Number.isInteger(code) && code !== 0) {
      cached.delete(target.channelId + '/' + target.revision);
      return { status: 'failed', receipt: null };
    }
    if (!res.ok || code !== 0) return { status: 'unknown', receipt: null };
    if (!feishu && (data.invaliduser || data.unlicenseduser)) return { status: 'failed', receipt: null };
    if (feishu && data.data?.chat_id && data.data.chat_id !== target.roomId)
      return { status: 'unknown', receipt: null };
    const ack = receipt.safeParse(feishu ? data.data?.message_id : data.msgid);
    return ack.success ? { status: 'sent', receipt: ack.data } : { status: 'unknown', receipt: null };
  } catch {
    return { status: 'unknown', receipt: null };
  }
}
