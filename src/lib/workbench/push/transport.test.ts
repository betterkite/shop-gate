import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { pushEndpoint, vapidConfig, wakeDevice } from './transport';

describe('device notification transport', () => {
  it('sends a signed wake-up to the browser service without task or account contents', async () => {
    const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const config = vapidConfig({
      SHOPGATE_WEB_PUSH_CONTACT: 'mailto:ops@example.invalid',
      SHOPGATE_WEB_PUSH_PRIVATE_KEY: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      ENCRYPTION_KEY: '01'.repeat(32),
    });
    expect(config).toBeTruthy();
    const request = vi.fn(
      async (_url: URL | RequestInfo, _init?: RequestInit) => new Response(null, { status: 201 }),
    );
    expect(await wakeDevice('https://fcm.googleapis.com/fcm/send/fixture', config!, request, 82000)).toBe(201);
    const init = request.mock.calls[0][1]!;
    expect(init.body).toBeUndefined();
    expect(init.redirect).toBe('error');
    expect(new Headers(init.headers).get('TTL')).toBe('82000');
    expect(new Headers(init.headers).get('Topic')).toBe('workbench-pending');
    const authorization = new Headers(init.headers).get('authorization')!;
    const token = authorization.match(/^vapid t=([^,]+), k=/)![1].split('.');
    expect(
      verify(
        'sha256',
        Buffer.from(token.slice(0, 2).join('.')),
        { key: pair.publicKey, dsaEncoding: 'ieee-p1363' },
        Buffer.from(token[2], 'base64url'),
      ),
    ).toBe(true);
    expect(JSON.parse(Buffer.from(token[1], 'base64url').toString()).aud).toBe('https://fcm.googleapis.com');
  });
  it('accepts only supported secure browser push service endpoints', () => {
    for (const url of [
      'http://fcm.googleapis.com/send/123',
      'https://localhost/internal',
      'https://fcm.googleapis.com.example.org/send',
      'https://user@web.push.apple.com/path',
    ])
      expect(() => pushEndpoint(url)).toThrow();
    expect(vapidConfig({})).toBeNull();
  });
});
