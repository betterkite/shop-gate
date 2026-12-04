// 验收传输仅把产品的固定本地模型入口转向本次回环 fixture。
const actualFetch = globalThis.fetch.bind(globalThis);
const web = new URL(process.env.BETTER_AUTH_URL);
const provider = new URL(process.env.QA125_PROVIDER);
if (!['localhost', '127.0.0.1'].includes(web.hostname) || provider.hostname !== '127.0.0.1') throw Error('Expected loopback QA services');
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.href === 'http://127.0.0.1:38082/v1/chat/completions') {
    return actualFetch(new URL('/v1/chat/completions', provider), { ...init, redirect: 'error' });
  }
  if (!['localhost', '127.0.0.1'].includes(url.hostname) || url.port !== web.port) {
    throw Error('Acceptance transport rejected an unconfigured destination');
  }
  return actualFetch(input, init);
};
