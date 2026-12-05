import { getProjectAuthConfig } from '@/lib/config/auth';

// The reverse proxy may use an internal origin when it constructs a Request.
// Only the request URL and explicitly configured browser origins are trusted.
export function invalidBrowserMutation(request: Request): boolean {
  if (request.method === 'GET' || request.method === 'HEAD') return false;
  if (request.headers.get('sec-fetch-site') === 'cross-site') return true;
  const origin = request.headers.get('origin');
  return (
    origin !== null &&
    origin !== new URL(request.url).origin &&
    !getProjectAuthConfig().trustedOrigins.includes(origin)
  );
}
