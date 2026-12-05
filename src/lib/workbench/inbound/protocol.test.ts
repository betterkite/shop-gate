import { describe, expect, it } from 'vitest';
import { isInboundCallbackRequest } from './callback-path';
import { command } from './contracts';
import { feishuCallback, wecomCallback } from './protocol';
import { fitReply } from './runtime';
import {
  encryptedEvent,
  encryptedWecom,
  feishu,
  feishuEvent,
  wxText,
  wxwork,
} from './__fixtures__/callbacks';

const now = 1_795_000_000_000;
describe('native inbound callbacks', () => {
  it('matches only supplier callback paths for the public proxy exception', () => {
    const url = '/api/workbench/inbound/callback/2bba1234-fc95-4e71-a1fe-a09a3ced01b1';
    expect(isInboundCallbackRequest(url, 'GET')).toBe(true);
    expect(isInboundCallbackRequest(url, 'POST')).toBe(true);
    expect(isInboundCallbackRequest(url, 'DELETE')).toBe(false);
    expect(isInboundCallbackRequest(url + '/settings', 'POST')).toBe(false);
    expect(isInboundCallbackRequest('/api/workbench/inbound', 'POST')).toBe(false);
  });

  it('accepts the encrypted Feishu URL challenge with its token, including when the platform omits signature headers', () => {
    const payload = { type: 'url_verification', challenge: 'platform-check', token: feishu.keys.token };
    const { raw } = encryptedEvent(payload, now);
    expect(feishuCallback(feishu, new Headers(), raw, now)).toEqual({
      kind: 'challenge',
      value: 'platform-check',
    });
    expect(() => feishuCallback(feishu, new Headers(), JSON.stringify(payload), now)).toThrow();
    expect(() =>
      feishuCallback(feishu, new Headers(), encryptedEvent({ ...payload, token: 'wrong' }, now).raw, now),
    ).toThrow();
  });

  it('requires the signature over the exact body, a fresh timestamp and the configured Feishu app and tenant', () => {
    const payload = feishuEvent();
    const { raw, headers } = encryptedEvent(payload, now);
    expect(feishuCallback(feishu, headers, raw, now)).toEqual({
      kind: 'message',
      message: {
        eventId: payload.header.event_id,
        messageId: 'om_fixture',
        roomId: 'oc_fixture',
        senderId: 'ou_fixture',
        text: '渠道提问',
      },
    });
    expect(() => feishuCallback(feishu, headers, raw + ' ', now)).toThrow();
    expect(() => feishuCallback(feishu, headers, raw, now + 301_000)).toThrow();
    expect(() => feishuCallback(feishu, new Headers(), raw, now)).toThrow();
    for (const field of ['token', 'app_id', 'tenant_key'] as const) {
      const different = feishuEvent();
      different.header[field] = 'other';
      const signed = encryptedEvent(different, now);
      expect(() => feishuCallback(feishu, signed.headers, signed.raw, now)).toThrow();
    }
  });

  it('ignores app/bot events and non-text messages and rejects cross-tenant senders', () => {
    const parse = (payload: ReturnType<typeof feishuEvent>) => {
      const { raw, headers } = encryptedEvent(payload, now);
      return feishuCallback(feishu, headers, raw, now);
    };
    const payload = feishuEvent();
    payload.event.sender.sender_type = 'app';
    expect(parse(payload)).toEqual({ kind: 'ignore' });
    payload.event.sender.sender_type = 'user';
    payload.event.message.message_type = 'image';
    expect(parse(payload)).toEqual({ kind: 'ignore' });
    payload.event.message.message_type = 'text';
    payload.event.sender.tenant_key = 'other';
    expect(() => parse(payload)).toThrow();
  });

  it('verifies the WeCom echo and the encrypted native text with a 64-bit MsgId and opaque CDATA', () => {
    const echo = encryptedWecom('123456789', wxwork.tenantId, now);
    echo.query.set('echostr', echo.encrypted);
    expect(wecomCallback(wxwork, echo.query, null, now)).toEqual({ kind: 'challenge', value: '123456789' });
    const xml = wxText().replace('渠道提问', '查看 <A&B> 和 </Content>');
    const { raw, query, encrypted } = encryptedWecom(xml, wxwork.tenantId, now);
    expect(wecomCallback(wxwork, query, raw, now)).toEqual({
      kind: 'message',
      message: {
        messageId: '18446744073709551610',
        eventId: '18446744073709551610',
        senderId: 'native-member',
        roomId: 'native-member',
        text: '查看 <A&B> 和 </Content>',
      },
    });
    query.set('echostr', encrypted);
    expect(() => wecomCallback(wxwork, query, null, now)).toThrow();
  });

  it('rejects a wrong verification signature, repeated signature field, stale time or wrong WeCom receive/app identity', () => {
    const { raw, query } = encryptedWecom(wxText(), wxwork.tenantId, now);
    expect(() => wecomCallback(wxwork, query, raw, now - 301_000)).toThrow();
    expect(() => wecomCallback({ ...wxwork, appId: '7' }, query, raw, now)).toThrow();
    const wrong = encryptedWecom(wxText(), 'other-corp', now);
    expect(() => wecomCallback(wxwork, wrong.query, wrong.raw, now)).toThrow();
    const otherApp = encryptedWecom(wxText().replace('1000042', '7'), wxwork.tenantId, now);
    expect(() => wecomCallback(wxwork, otherApp.query, otherApp.raw, now)).toThrow();
    query.append('nonce', 'duplicate');
    expect(() => wecomCallback(wxwork, query, raw, now)).toThrow();
    query.set('nonce', 'unverified');
    expect(() => wecomCallback(wxwork, query, raw, now)).toThrow();
  });

  it('rejects ambiguous XML fields, nested markup, oversized questions, unapproved URL fields and ignores media', () => {
    const parse = (xml: string) => {
      const { raw, query } = encryptedWecom(xml, wxwork.tenantId, now);
      return wecomCallback(wxwork, query, raw, now);
    };
    expect(() => parse(wxText().replace('</xml>', '<FromUserName>other</FromUserName></xml>'))).toThrow();
    expect(() => parse(wxText().replace('<Content>', '<Content><child/>'))).toThrow();
    expect(() => parse(wxText().replace('渠道提问', '长'.repeat(4001)))).toThrow();
    expect(parse(wxText().replace('[text]', '[image]'))).toEqual({ kind: 'ignore' });
    expect(
      command.safeParse({
        action: 'register',
        provider: 'feishu',
        tenantId: 't',
        appId: 'a',
        ...feishu.keys,
        url: 'https://unregistered.invalid',
      }).success,
    ).toBe(false);
  });

  it('keeps multi-byte answers within the configured channel byte limit without breaking Unicode', () => {
    for (const [provider, bytes] of [
      ['wxwork', 2048],
      ['feishu', 8192],
    ] as const) {
      expect(fitReply('完整', provider)).toBe('完整');
      const bounded = fitReply('🦚库存'.repeat(2000), provider);
      expect(Buffer.byteLength(bounded)).toBeLessThanOrEqual(bytes);
      expect(bounded.isWellFormed()).toBe(true);
      expect(bounded).toContain('完整回复见工作台');
    }
  });
});
