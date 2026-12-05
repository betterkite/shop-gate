import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { WorkbenchProblem } from '../access';

export function pushEndpoint(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new WorkbenchProblem(422, '设备通知地址无效。');
  }
  const hosts = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com'];
  const allowed = hosts.includes(url.hostname) || url.hostname.endsWith('.notify.windows.com');
  if (
    !allowed ||
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    url.hash ||
    url.pathname === '/'
  )
    throw new WorkbenchProblem(422, '当前部署不支持此浏览器的推送服务。');
  return url;
}

export function vapidConfig(env: Readonly<Record<string, string | undefined>> = process.env) {
  const pem = env.SHOPGATE_WEB_PUSH_PRIVATE_KEY;
  const subject = env.SHOPGATE_WEB_PUSH_CONTACT;
  if (
    !pem ||
    !subject ||
    !/^(mailto:|https:\/\/)/.test(subject) ||
    !/^[0-9a-f]{64}$/i.test(env.ENCRYPTION_KEY ?? '')
  )
    return null;
  const key = createPrivateKey(pem.replace(/\\n/g, '\n'));
  const jwk = createPublicKey(key).export({ format: 'jwk' });
  if (jwk.crv !== 'P-256' || !jwk.x || !jwk.y) throw new Error('Invalid device notification configuration');
  const publicKey = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x, 'base64url'),
    Buffer.from(jwk.y, 'base64url'),
  ]).toString('base64url');
  return { key, subject, publicKey };
}

// Send a wake-up only. The service worker reads notifications using the current login.
export async function wakeDevice(
  endpoint: string,
  config: NonNullable<ReturnType<typeof vapidConfig>>,
  transport = fetch,
  ttlSeconds = 86400,
) {
  const url = pushEndpoint(endpoint);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const content =
    encode({ typ: 'JWT', alg: 'ES256' }) +
    '.' +
    encode({ aud: url.origin, exp: Math.floor(Date.now() / 1000) + 3600, sub: config.subject });
  const token =
    content +
    '.' +
    sign('sha256', Buffer.from(content), { key: config.key, dsaEncoding: 'ieee-p1363' }).toString(
      'base64url',
    );
  const response = await transport(url, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
    headers: {
      Authorization: 'vapid t=' + token + ', k=' + config.publicKey,
      TTL: String(ttlSeconds),
      Topic: 'workbench-pending',
      'Content-Length': '0',
    },
  });
  await response.body?.cancel();
  return response.status;
}
