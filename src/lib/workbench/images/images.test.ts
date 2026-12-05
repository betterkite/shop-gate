import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { describe, it, expect, vi } from 'vitest';
import { normalizeRaster, readLimited, withDecodeBudget, withUploadSlot } from './bytes';
import { confirmation, maxReferenceBytes, planInput, type Plan } from './contracts';
import { imagePlanLinks } from './links';
import { imageService } from './provider';
import { imageCredential, imageSettings } from './settings';
import { openAIImages } from './openai';

const pixels = (width = 12, height = 9, alpha = false) =>
  sharp({
    create: {
      width,
      height,
      channels: alpha ? 4 : 3,
      background: { r: 40, g: 100, b: 190, alpha: alpha ? 0.5 : 1 },
    },
  });

describe('product photo input', () => {
  it('decodes PNG, honors JPEG orientation, strips metadata and converts opaque and transparent AVIF', async () => {
    const png = await normalizeRaster(await pixels(4096, 1).png().toBuffer(), 'image/png');
    expect(png).toMatchObject({ width: 4096, height: 1, mime: 'image/png' });
    const oriented = await pixels().withMetadata({ orientation: 6 }).jpeg().toBuffer();
    const jpeg = await normalizeRaster(oriented, 'image/jpeg');
    expect(jpeg).toMatchObject({ width: 9, height: 12, mime: 'image/jpeg' });
    expect((await sharp(jpeg.bytes).metadata()).exif).toBeUndefined();
    for (const alpha of [false, true]) {
      const packed = await pixels(20, 18, alpha).avif().toBuffer();
      const decoded = await normalizeRaster(packed, 'image/avif');
      expect(decoded).toMatchObject({ width: 20, height: 18, mime: alpha ? 'image/png' : 'image/jpeg' });
      expect((await sharp(decoded.bytes).metadata()).format).toBe(alpha ? 'png' : 'jpeg');
    }
  });
  it('rejects oversized edges, false MIME, truncated frames, unsupported types and oversized bodies', async () => {
    const png = await pixels().png().toBuffer();
    await expect(normalizeRaster(await pixels(4097, 1).png().toBuffer(), 'image/png')).rejects.toMatchObject({
      status: 422,
    });
    await expect(normalizeRaster(png, 'image/jpeg')).rejects.toMatchObject({ status: 422 });
    await expect(normalizeRaster(png, 'image/avif')).rejects.toMatchObject({ status: 422 });
    await expect(normalizeRaster(png.subarray(0, 25), 'image/png')).rejects.toMatchObject({ status: 422 });
    await expect(normalizeRaster(await pixels().webp().toBuffer(), 'image/webp')).rejects.toMatchObject({
      status: 415,
    });
    await expect(normalizeRaster(Buffer.from('<svg/>'), 'image/svg+xml')).rejects.toMatchObject({
      status: 415,
    });
    await expect(normalizeRaster(Buffer.alloc(maxReferenceBytes + 1), 'image/png')).rejects.toMatchObject({
      status: 413,
    });
    const stream = (n: number) =>
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(n));
          c.close();
        },
      });
    expect((await readLimited(stream(maxReferenceBytes), maxReferenceBytes)).length).toBe(16 * 1024 * 1024);
    await expect(readLimited(stream(65), 64)).rejects.toMatchObject({ status: 413 });
  });
  it('caps concurrent work before body reads and releases slots after failure', async () => {
    const wait = Promise.withResolvers<void>();
    const decode = withDecodeBudget(4096 * 4096, () => wait.promise);
    await expect(withDecodeBudget(1, async () => true)).rejects.toMatchObject({ status: 429 });
    const first = withUploadSlot(() => wait.promise);
    const second = withUploadSlot(() => wait.promise);
    const read = vi.fn();
    try {
      await expect(withUploadSlot(read)).rejects.toMatchObject({ status: 429 });
      expect(read).not.toHaveBeenCalled();
    } finally {
      wait.resolve();
      await Promise.all([decode, first, second]);
    }
    await expect(
      withUploadSlot(async () => {
        throw Error('decode');
      }),
    ).rejects.toThrow('decode');
    await expect(withUploadSlot(async () => 1)).resolves.toBe(1);
  });
});

const id = randomUUID();
const plan: Plan = {
  id,
  seriesId: id,
  parentId: null,
  version: null,
  instructions: '',
  prompt: '保留颜色',
  purpose: 'listing',
  referenceIds: [randomUUID()],
  size: '1024x1024',
  model: 'fixture-image',
  capCents: 25,
  estimateCents: 18,
  actualCents: null,
  receiptId: null,
  disputedCents: null,
  provider: 'gateway-v1',
  upstreamId: null,
  state: 'quoted',
  message: null,
  createdAt: '2026-12-05T01:00:00Z',
  expiresAt: '2026-12-05T01:15:00Z',
};
const billing = { actual_cents: 13, receipt_id: 'fixture-receipt', currency: 'CNY' };
const complete = (image: unknown, charge: unknown = billing) => ({
  operation_id: id,
  status: 'complete',
  image,
  billing: charge,
});

describe('dedicated, capped image gateway using an in-process transport', () => {
  it('sends ordered local bytes, a separate base image, fixed id and ceiling, then validates output', async () => {
    const a = await pixels().jpeg().toBuffer(),
      b = await pixels().png().toBuffer();
    const base = await pixels(64, 64).png().toBuffer();
    const result = await pixels(1024, 1024).png().toBuffer();
    const transport = vi.fn<typeof fetch>(async (url, options) => {
      expect(url).toBe('http://127.0.0.1:38083/v1/product-images');
      expect(options).toMatchObject({ method: 'POST', redirect: 'error', credentials: 'omit' });
      const headers = new Headers(options?.headers);
      expect(headers.get('authorization')).toBe('Bearer offline');
      expect(headers.get('idempotency-key')).toBe(id);
      const form = options?.body as FormData;
      expect(form.get('max_charge_cents')).toBe('25');
      expect(form.get('model')).toBe(plan.model);
      expect(form.get('currency')).toBe('CNY');
      expect(Buffer.from(await (form.get('base_image') as Blob).arrayBuffer())).toEqual(base);
      for (const [i, file] of form.getAll('reference_image').entries()) {
        expect(Buffer.from(await (file as Blob).arrayBuffer())).toEqual([a, b][i]);
      }
      expect(form.has('actor_id')).toBe(false);
      return Response.json(complete({ mime: 'image/png', b64_json: result.toString('base64') }));
    });
    const output = await imageService('offline', transport).submit(
      plan,
      [
        { mime: 'image/jpeg', bytes: a },
        { mime: 'image/png', bytes: b },
      ],
      { mime: 'image/png', bytes: base },
    );
    expect(output).toMatchObject({ state: 'complete', billing });
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it('keeps raw errors private and refuses redirects, returned URLs, wrong operation ids and corrupt or wrong-size output', async () => {
    const png = await pixels().png().toBuffer();
    const cases = [
      {
        reply: new Response(null, { status: 307, headers: { location: 'https://other.invalid/a' } }),
        state: 'unknown',
      },
      { reply: Response.json({ ...complete({}), operation_id: randomUUID() }), state: 'unknown' },
      { reply: Response.json(complete({ url: 'https://other.invalid/a' })), state: 'failed' },
      {
        reply: Response.json(
          complete({ mime: 'image/png', b64_json: 'data:image/png;base64,' + png.toString('base64') }),
        ),
        state: 'failed',
      },
      {
        reply: Response.json(complete({ mime: 'image/png', b64_json: png.toString('base64') })),
        state: 'failed',
      },
      {
        reply: Response.json(
          { status: 'failed', operation_id: id, billing: { ...billing, actual_cents: 0 } },
          { status: 422 },
        ),
        state: 'failed',
      },
      { reply: Response.json(complete({}, { ...billing, actual_cents: 26 })), state: 'unknown' },
    ];
    for (const { reply, state } of cases) {
      const transport = vi.fn<typeof fetch>(async () => reply);
      const output = await imageService('offline', transport).lookup(plan);
      expect(output.state).toBe(state);
      expect(output).not.toHaveProperty('bytes');
      expect(transport.mock.calls[0][0]).toBe('http://127.0.0.1:38083/v1/product-images/' + id);
      expect(transport).toHaveBeenCalledTimes(1);
    }
    const outage = await imageService('offline', async () => {
      throw Error('private-service-details');
    }).lookup(plan);
    expect(outage).toMatchObject({ state: 'unknown', billing: null });
    expect(JSON.stringify(outage)).not.toContain('private-service-details');
  });
  it('extracts only local, actor-scoped workspace links for review', () => {
    const here = '/workbench/images?workspace_id=account%3Amember&plan_id=' + id;
    const text =
      '[查看方案](' +
      here +
      ') ' +
      here +
      ' https://elsewhere.invalid' +
      here +
      ' /workbench/images?workspace_id=other&plan_id=' +
      id +
      ' ' +
      here +
      '&redirect=https://elsewhere.invalid';
    expect(imagePlanLinks(text, 'account:member')).toEqual([here]);
  });
  it('requires explicit server prices, strict plan inputs and an affirmative ceiling', () => {
    expect(() => imageService('')).toThrow();
    expect(() => imageSettings('team', {})).toThrow();
    expect(() => imageSettings('team', { SHOPGATE_IMAGE_SERVICE: 'https://other.invalid' })).toThrow();
    const spec = { kind: 'generate', purpose: 'listing', instructions: '', referenceIds: [id] };
    expect(planInput.safeParse(spec).success).toBe(true);
    expect(
      planInput.safeParse({ ...spec, referenceIds: [], instructions: '一双浅色跑鞋，白底示意图' }).success,
    ).toBe(true);
    expect(planInput.safeParse({ ...spec, referenceIds: [], instructions: '' }).success).toBe(false);
    for (const extra of [
      { url: 'https://somewhere.invalid' },
      { apiKey: 'fixture' },
      { instructions: '请采用 https://other.invalid/a.png' },
      { referenceIds: ['https://other.invalid'] },
      { referenceIds: [id, id] },
      { referenceIds: Array.from({ length: 5 }, () => randomUUID()) },
    ]) {
      expect(planInput.safeParse({ ...spec, ...extra }).success).toBe(false);
    }
    expect(confirmation.safeParse({ confirmed: false, capCents: 25 }).success).toBe(false);
  });
});

describe('official Images HTTP adapter with isolated offline transport', () => {
  const official: Plan = { ...plan, provider: 'openai-images', model: 'gpt-image-1', referenceIds: [] };
  it('submits text as JSON and validates generated bytes without turning token usage into a charge', async () => {
    const png = await pixels(1024, 1024).png().toBuffer();
    const transport = vi.fn<typeof fetch>(async (url, options) => {
      expect(url).toBe('https://api.openai.com/v1/images/generations');
      expect(options).toMatchObject({ method: 'POST', redirect: 'error', credentials: 'omit' });
      const headers = new Headers(options?.headers);
      expect(headers.get('authorization')).toBe('Bearer offline-one');
      expect(headers.get('x-client-request-id')).toBe(id);
      expect(headers.get('content-type')).toBe('application/json');
      expect(JSON.parse(String(options?.body))).toEqual({
        model: 'gpt-image-1',
        prompt: official.prompt,
        size: official.size,
        n: 1,
        quality: 'low',
        output_format: 'png',
      });
      return Response.json(
        { data: [{ b64_json: png.toString('base64') }], usage: { total_tokens: 1234 } },
        { headers: { 'x-request-id': 'req_fixture' } },
      );
    });
    const adapter = openAIImages('offline-one', transport);
    const result = await adapter.submit(official, [], null);
    expect(result).toMatchObject({ state: 'complete', billing: null, upstreamId: 'req_fixture' });
    if (result.state !== 'complete') throw Error('missing offline image');
    expect(await sharp(result.bytes).metadata()).toMatchObject({ format: 'png', width: 1024, height: 1024 });
    expect((await adapter.lookup(official)).billing).toBeNull();
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('sends image edits as multipart with the selected base first and references in order', async () => {
    const reference = { mime: 'image/jpeg' as const, bytes: await pixels().jpeg().toBuffer() };
    const base = { mime: 'image/png' as const, bytes: await pixels(1024, 1024).png().toBuffer() };
    for (const parent of [null, base]) {
      const transport = vi.fn<typeof fetch>(async (url, options) => {
        expect(url).toBe('https://api.openai.com/v1/images/edits');
        expect(new Headers(options?.headers).has('content-type')).toBe(false);
        const form = options?.body as FormData;
        const inputs = form.getAll('image[]') as Blob[];
        const sources = parent ? [base, reference] : [reference];
        expect(inputs.map((blob) => blob.type)).toEqual(sources.map((x) => x.mime));
        for (const [i, blob] of inputs.entries())
          expect(Buffer.from(await blob.arrayBuffer())).toEqual(sources[i].bytes);
        expect(form.get('n')).toBe('1');
        return Response.json({ data: [{ b64_json: base.bytes.toString('base64') }] });
      });
      expect(await openAIImages('offline', transport).submit(official, [reference], parent)).toMatchObject({
        state: 'complete',
        billing: null,
      });
      expect(transport).toHaveBeenCalledTimes(1);
    }
  });
  it('publishes no image on HTTP errors, malformed bytes, URL-only responses, or a lost acknowledgement', async () => {
    for (const deliver of [
      async () => Response.redirect('https://other.invalid/a'),
      async () => Response.json({ data: [{ url: 'https://other.invalid/image' }] }),
      async () => Response.json({ data: [{ b64_json: 'AAAA' }] }),
      async () => Response.json({ error: 'private-message' }, { status: 403 }),
      async () => {
        throw Error('private-transport-detail');
      },
    ]) {
      const transport = vi.fn<typeof fetch>(deliver);
      const adapter = openAIImages('offline', transport);
      const outcome = await adapter.submit(official, [], null);
      expect(['unknown', 'failed']).toContain(outcome.state);
      expect(outcome.billing).toBeNull();
      expect(outcome).not.toHaveProperty('bytes');
      expect(JSON.stringify(outcome)).not.toContain('private-');
      await adapter.lookup(official);
      expect(transport).toHaveBeenCalledTimes(1);
    }
  });
  it('requires distinct operator bindings and never uses another workspaces token or a global token', () => {
    const env: Record<string, string> = {
      SHOPGATE_IMAGE_BINDINGS: JSON.stringify({ w1: 'FIRST', w2: 'SECOND' }),
      SHOPGATE_IMAGE_SERVICE_TOKEN: 'global-unused',
    };
    for (const alias of ['FIRST', 'SECOND']) {
      const prefix = 'SHOPGATE_IMAGE_' + alias + '_';
      for (const [key, value] of Object.entries({
        SERVICE: 'openai-images',
        MODEL: 'gpt-image-1',
        ESTIMATE_CENTS: '14',
        MAX_CENTS: '22',
        WORKSPACE_MONTH_CENTS: '200',
        USER_MONTH_CENTS: '100',
      }))
        env[prefix + key] = value;
    }
    env.SHOPGATE_IMAGE_FIRST_SERVICE_TOKEN = 'first-test-only';
    expect(imageCredential(imageSettings('w1', env), env)).toBe('first-test-only');
    expect(() => imageCredential(imageSettings('w2', env), env)).toThrow();
    expect(() => imageSettings('FIRST', env)).toThrow();
    expect(() =>
      imageSettings('w1', { ...env, SHOPGATE_IMAGE_BINDINGS: '{"w1":"SECOND","w2":"SECOND"}' }),
    ).toThrow();
    expect(() =>
      imageSettings('w1', { ...env, SHOPGATE_IMAGE_FIRST_SERVICE: 'https://other.invalid' }),
    ).toThrow();
  });
});
