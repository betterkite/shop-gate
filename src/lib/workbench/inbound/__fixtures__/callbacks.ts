import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import type { Source } from '../contracts';

export const feishu: Source = {
  provider: 'feishu',
  tenantId: 'fixture-tenant',
  appId: 'cli_fixture',
  keys: { token: 'fixture-feishu-token', encryptKey: 'fixture-feishu-encryption' },
};
export const wxwork: Source = {
  provider: 'wxwork',
  tenantId: 'wwFixture',
  appId: '1000042',
  keys: { token: 'fixtureWecomToken', encryptKey: Buffer.alloc(32, 73).toString('base64').slice(0, -1) },
};

export function feishuEvent() {
  return {
    schema: '2.0',
    header: {
      app_id: feishu.appId,
      tenant_key: feishu.tenantId,
      event_type: 'im.message.receive_v1',
      token: feishu.keys.token,
      event_id: 'fixture-event-1',
    },
    event: {
      sender: { sender_id: { open_id: 'ou_fixture' }, sender_type: 'user', tenant_key: feishu.tenantId },
      message: {
        message_id: 'om_fixture',
        message_type: 'text',
        chat_id: 'oc_fixture',
        content: JSON.stringify({ text: '渠道提问' }),
      },
    },
  };
}
export function encryptedEvent(payload: unknown, now = Date.now(), source = feishu) {
  const iv = randomBytes(16);
  const key = createHash('sha256').update(source.keys.encryptKey).digest();
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  const encrypt = Buffer.concat([
    iv,
    cipher.update(JSON.stringify(payload), 'utf8'),
    cipher.final(),
  ]).toString('base64');
  const raw = JSON.stringify({ encrypt });
  const timestamp = String(Math.floor(now / 1000));
  const nonce = randomBytes(12).toString('hex');
  const signature = createHash('sha256')
    .update(timestamp + nonce + source.keys.encryptKey + raw)
    .digest('hex');
  return {
    raw,
    headers: new Headers({
      'X-Lark-Request-Timestamp': timestamp,
      'X-Lark-Request-Nonce': nonce,
      'X-Lark-Signature': signature,
    }),
  };
}

export function wxText() {
  return (
    '<xml><ToUserName><![CDATA[wwFixture]]></ToUserName><FromUserName><![CDATA[native-member]]></FromUserName>' +
    '<CreateTime>1730000000</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[渠道提问]]></Content>' +
    '<MsgId>18446744073709551610</MsgId><AgentID>1000042</AgentID></xml>'
  );
}
export function encryptedWecom(plaintext: string, receiveId = wxwork.tenantId, now = Date.now()) {
  const key = Buffer.from(wxwork.keys.encryptKey + '=', 'base64');
  const size = Buffer.alloc(4);
  size.writeUInt32BE(Buffer.byteLength(plaintext));
  const frame = Buffer.concat([randomBytes(16), size, Buffer.from(plaintext), Buffer.from(receiveId)]);
  const pad = 32 - (frame.length % 32);
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([
    cipher.update(Buffer.concat([frame, Buffer.alloc(pad, pad)])),
    cipher.final(),
  ]).toString('base64');
  const timestamp = String(Math.floor(now / 1000));
  const nonce = randomBytes(12).toString('hex');
  const signature = createHash('sha1')
    .update([wxwork.keys.token, timestamp, nonce, encrypted].sort().join(''))
    .digest('hex');
  const query = new URLSearchParams({ msg_signature: signature, timestamp, nonce });
  const raw =
    '<xml><ToUserName><![CDATA[' +
    wxwork.tenantId +
    ']]></ToUserName><Encrypt><![CDATA[' +
    encrypted +
    ']]></Encrypt><AgentID>' +
    wxwork.appId +
    '</AgentID></xml>';
  return { encrypted, query, raw };
}
