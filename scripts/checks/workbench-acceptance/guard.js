// 模型请求和只读日报使用同一验收回环服务，各自限定路径。
const actualFetch = globalThis.fetch.bind(globalThis);
const web = new URL(process.env.BETTER_AUTH_URL);
const provider = new URL(process.env.QA125_PROVIDER);
if (!['localhost', '127.0.0.1'].includes(web.hostname) || provider.hostname !== '127.0.0.1') throw Error('Expected loopback QA services');
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.href === 'http://127.0.0.1:38082/v1/chat/completions') {
    return actualFetch(new URL('/v1/chat/completions', provider), { ...init, redirect: 'error' });
  }
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
  if (url.origin === provider.origin && url.pathname === '/temu-daily' && method === 'GET') {
    return actualFetch(input, { ...init, redirect: 'error' });
  }
  if (!['localhost', '127.0.0.1'].includes(url.hostname) || url.port !== web.port) {
    throw Error('Acceptance transport rejected an unconfigured destination');
  }
  return actualFetch(input, init);
};
