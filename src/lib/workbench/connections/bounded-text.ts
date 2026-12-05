export async function* boundedChunks(response: Response | Request, maxBytes = 65536) {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new RangeError('正文超出字节上限。');
      yield decoder.decode(value, { stream: true });
    }
    yield decoder.decode();
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function limitedBody(response: Response | Request, maxBytes = 65536) {
  let result = '';
  for await (const chunk of boundedChunks(response, maxBytes)) result += chunk;
  return result;
}
