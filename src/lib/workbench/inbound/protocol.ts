import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { feishuMessageId, wecomDirectUser } from './native-address';
import { externalId, question, type Callback, type Source } from './contracts';

const denied = () => new WorkbenchProblem(403, '渠道来源验证失败。');
const malformed = () => new WorkbenchProblem(422, '渠道回调内容无效。');
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function equal(a: string, b: string) {
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function timestamp(value: string | null, now: number) {
  if (!value || !/^\d{10}$/.test(value) || Math.abs(now / 1000 - Number(value)) > 300) throw denied();
  return value;
}

function nonce(value: string | null) {
  if (!value || !/^[\x21-\x7e]{1,256}$/.test(value)) throw denied();
  return value;
}

function base64(value: string) {
  const bytes = Buffer.from(value, 'base64');
  if (!bytes.length || bytes.toString('base64') !== value) throw denied();
  return bytes;
}

const handshake = z.object({
  type: z.literal('url_verification'),
  token: z.string(),
  challenge: z.string().min(1).max(1024),
});
const feishuHeader = z.object({
  schema: z.literal('2.0'),
  header: z.object({
    token: z.string(),
    tenant_key: externalId,
    app_id: externalId,
    event_type: externalId,
    event_id: externalId,
  }),
});
const feishuMessage = z.object({
  sender: z.object({
    sender_type: z.string(),
    sender_id: z.object({ open_id: externalId.optional() }),
    tenant_key: externalId.optional(),
  }),
  message: z.object({
    message_id: externalId.regex(feishuMessageId),
    chat_id: externalId,
    message_type: z.string(),
    content: z.string(),
  }),
});

export function feishuCallback(source: Source, headers: Headers, raw: string, now = Date.now()): Callback {
  const signed = ['x-lark-request-timestamp', 'x-lark-request-nonce', 'x-lark-signature'].some((key) =>
    headers.has(key),
  );
  if (signed) {
    const time = timestamp(headers.get('x-lark-request-timestamp'), now);
    const salt = nonce(headers.get('x-lark-request-nonce'));
    const signature = createHash('sha256')
      .update(time)
      .update(salt)
      .update(source.keys.encryptKey)
      .update(raw)
      .digest('hex');
    if (!equal(signature, headers.get('x-lark-signature') ?? '')) throw denied();
  }

  // URL verification may lack signature headers. Only a decrypted challenge with the correct token can pass unsigned.
  let payload;
  try {
    const { encrypt } = z.strictObject({ encrypt: z.string() }).parse(JSON.parse(raw));
    const bytes = base64(encrypt);
    const key = createHash('sha256').update(source.keys.encryptKey).digest();
    const cipher = createDecipheriv('aes-256-cbc', key, bytes.subarray(0, 16));
    payload = JSON.parse(utf8.decode(Buffer.concat([cipher.update(bytes.subarray(16)), cipher.final()])));
  } catch {
    throw denied();
  }
  const challenge = handshake.safeParse(payload);
  if (challenge.success) {
    if (!equal(challenge.data.token, source.keys.token)) throw denied();
    return { kind: 'challenge', value: challenge.data.challenge };
  }
  if (!signed) throw denied();
  const { header } = feishuHeader.parse(payload);
  if (
    !equal(header.token, source.keys.token) ||
    header.tenant_key !== source.tenantId ||
    header.app_id !== source.appId
  )
    throw denied();
  if (header.event_type !== 'im.message.receive_v1') return { kind: 'ignore' };
  const { sender, message } = feishuMessage.parse(payload.event);
  if (sender.sender_type !== 'user' || message.message_type !== 'text') return { kind: 'ignore' };
  if (!sender.sender_id.open_id || (sender.tenant_key && sender.tenant_key !== source.tenantId))
    throw denied();
  const { text } = z.object({ text: question }).parse(JSON.parse(message.content));
  return {
    kind: 'message',
    message: {
      senderId: sender.sender_id.open_id,
      roomId: message.chat_id,
      text,
      messageId: message.message_id,
      eventId: header.event_id,
    },
  };
}

// WeCom's application text callback consists of direct scalar children of <xml>.
// Parse that subset only. CDATA is opaque; elements, attributes or declarations inside fields are rejected.
function decodeEntities(raw: string) {
  return raw.replace(
    /&(#x[0-9a-fA-F]+;|#\d+;|lt;|gt;|amp;|quot;|apos;)?/g,
    (_, entity: string | undefined) => {
      if (!entity) throw malformed();
      const names: Record<string, string> = {
        'lt;': '<',
        'gt;': '>',
        'amp;': '&',
        'quot;': '"',
        'apos;': "'",
      };
      if (entity in names) return names[entity];
      const hex = entity.startsWith('#x');
      const point = parseInt(entity.slice(hex ? 2 : 1, -1), hex ? 16 : 10);
      if (
        !(
          point === 9 ||
          point === 10 ||
          point === 13 ||
          (point >= 32 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff))
        )
      )
        throw malformed();
      return String.fromCodePoint(point);
    },
  );
}

function xmlFields(raw: string): Record<string, string> {
  const root =
    /^\s*(?:<\?xml\s+version=["']1\.0["'](?:\s+encoding=["']UTF-8["'])?\s*\?>\s*)?<xml>([\s\S]*)<\/xml>\s*$/i.exec(
      raw,
    );
  if (!root) throw malformed();
  const body = root[1].trim();
  const fields: Record<string, string> = Object.create(null);
  const start = /\s*<([A-Za-z][A-Za-z0-9_]*)>/y;
  let pos = 0;
  while (pos < body.length) {
    start.lastIndex = pos;
    const name = start.exec(body)?.[1];
    if (!name || Object.hasOwn(fields, name)) throw malformed();
    pos = start.lastIndex;
    let value = '';
    while (true) {
      if (body.startsWith('</' + name + '>', pos)) {
        pos += name.length + 3;
        break;
      }
      if (body.startsWith('<![CDATA[', pos)) {
        const end = body.indexOf(']]>', pos + 9);
        if (end < 0) throw malformed();
        value += body.slice(pos + 9, end);
        pos = end + 3;
      } else {
        const end = body.indexOf('<', pos);
        if (end <= pos) throw malformed();
        value += decodeEntities(body.slice(pos, end));
        pos = end;
      }
    }
    fields[name] = value;
  }
  return fields;
}

function only(query: URLSearchParams, key: string) {
  const values = query.getAll(key);
  if (values.length !== 1) throw denied();
  return values[0];
}

function decryptWecom(source: Source, encoded: string) {
  try {
    const key = base64(source.keys.encryptKey + '=');
    const cipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16));
    cipher.setAutoPadding(false);
    const plain = Buffer.concat([cipher.update(base64(encoded)), cipher.final()]);
    const pad = plain[plain.length - 1];
    if (plain.length % 32 || pad < 1 || pad > 32 || !plain.subarray(-pad).equals(Buffer.alloc(pad, pad)))
      throw denied();
    const length = plain.readUInt32BE(16);
    const end = 20 + length;
    if (
      !length ||
      end >= plain.length - pad ||
      !equal(utf8.decode(plain.subarray(end, -pad)), source.tenantId)
    )
      throw denied();
    return utf8.decode(plain.subarray(20, end));
  } catch {
    throw denied();
  }
}

export function wecomCallback(
  source: Source,
  query: URLSearchParams,
  raw: string | null,
  now = Date.now(),
): Callback {
  const time = timestamp(only(query, 'timestamp'), now);
  const salt = nonce(only(query, 'nonce'));
  const outer = raw === null ? null : xmlFields(raw);
  const encrypted = outer ? outer.Encrypt : only(query, 'echostr');
  if (!encrypted || encrypted.length > 65536) throw malformed();
  const signature = createHash('sha1')
    .update([source.keys.token, time, salt, encrypted].sort().join(''))
    .digest('hex');
  if (!equal(signature, only(query, 'msg_signature'))) throw denied();
  const plaintext = decryptWecom(source, encrypted);
  if (!outer) {
    // A signed encrypted POST body must never be usable as a GET decryption oracle.
    if (!/^[\x21-\x7e]{1,1024}$/.test(plaintext) || /[<>]/.test(plaintext)) throw denied();
    return { kind: 'challenge', value: plaintext };
  }
  if (outer.ToUserName !== source.tenantId || (outer.AgentID !== undefined && outer.AgentID !== source.appId))
    throw denied();
  const inner = xmlFields(plaintext);
  if (inner.ToUserName !== source.tenantId || inner.AgentID !== source.appId) throw denied();
  if (inner.MsgType !== 'text') return { kind: 'ignore' };
  const senderId = externalId.parse(inner.FromUserName);
  if (!wecomDirectUser(senderId)) throw denied();
  const messageId = z
    .string()
    .regex(/^\d{1,20}$/)
    .parse(inner.MsgId);
  // Standard self-built application messages are one-to-one, identified by the confirmed native member ID.
  if (inner.ChatId || inner.ChatID) return { kind: 'ignore' };
  return {
    kind: 'message',
    message: {
      senderId,
      roomId: senderId,
      messageId,
      eventId: messageId,
      text: question.parse(inner.Content),
    },
  };
}
