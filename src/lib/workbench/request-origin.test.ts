import { afterEach, describe, expect, it, vi } from 'vitest';
import { invalidBrowserMutation } from './request-origin';

describe('workbench mutations behind a reverse proxy', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('accepts the configured public origin and rejects an unregistered origin or cross-site request', () => {
    vi.stubEnv('SHOPGATE_AUTH_TRUSTED_ORIGINS', 'http://127.0.0.1:3000');
    const request = (origin: string, site = 'same-origin') =>
      new Request('http://localhost:3000/workbench', {
        method: 'POST',
        headers: { origin, 'sec-fetch-site': site },
      });
    expect(invalidBrowserMutation(request('http://127.0.0.1:3000'))).toBe(false);
    expect(invalidBrowserMutation(request('http://localhost:3000'))).toBe(false);
    expect(invalidBrowserMutation(request('http://127.0.0.1:3001'))).toBe(true);
    expect(invalidBrowserMutation(request('http://127.0.0.1:3000', 'cross-site'))).toBe(true);
  });
});
