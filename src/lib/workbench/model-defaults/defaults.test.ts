import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { PI_AGENT_DEFAULT_MODEL } from '@/lib/constants/models';
import type { PiAgentMessage } from '@/lib/agent/types';
import { executionMessages } from '../agents/model';
import { imageOfferSettings, imageOffers, imageSettings } from '../images/settings';
import { openAIImages } from '../images/openai';
import type { Plan } from '../images/contracts';
import { workspaceContextManager } from './context';

vi.mock('@/lib/auth/access', () => ({ getAuthSession: vi.fn() }));
vi.mock('@/lib/db/client', () => ({ prisma: {} }));

describe('licensed model parameters', () => {
  const env = {
    SHOPGATE_IMAGE_BINDINGS: '{"shop":"SHOP"}',
    SHOPGATE_IMAGE_SHOP_SERVICE: 'openai-images',
    SHOPGATE_IMAGE_SHOP_MODEL: 'gpt-image-1',
    SHOPGATE_IMAGE_SHOP_ESTIMATE_CENTS: '10',
    SHOPGATE_IMAGE_SHOP_MAX_CENTS: '15',
    SHOPGATE_IMAGE_SHOP_WORKSPACE_MONTH_CENTS: '100',
    SHOPGATE_IMAGE_SHOP_USER_MONTH_CENTS: '50',
  };
  const extra = { model: 'gpt-image-1', quality: 'high', estimateCents: 30, capCents: 40 };
  it('retains legacy quality and refuses invalid, duplicate or unpriced deployment options', () => {
    expect(imageOffers(imageOfferSettings('shop', env))).toEqual([
      {
        provider: 'openai-images',
        binding: 'SHOP',
        model: 'gpt-image-1',
        quality: 'low',
        estimateCents: 10,
        capCents: 15,
      },
    ]);
    for (const invalid of [
      'invalid json',
      JSON.stringify([extra, extra]),
      JSON.stringify([{ ...extra, quality: 'low' }]),
      JSON.stringify([{ ...extra, quality: 'provider' }]),
      JSON.stringify([{ ...extra, model: 'other' }]),
      JSON.stringify([{ ...extra, capCents: 29 }]),
      JSON.stringify([{ ...extra, url: 'https://fixture.invalid' }]),
    ]) {
      const configured = { ...env, SHOPGATE_IMAGE_SHOP_OPTIONS: invalid };
      expect(() => imageOfferSettings('shop', configured)).toThrow();
      expect(imageSettings('shop', configured).binding).toBe('SHOP');
    }
    const gateway = { ...env, SHOPGATE_IMAGE_SHOP_SERVICE: 'gateway-v1' };
    expect(imageOffers(imageOfferSettings('shop', gateway))[0].quality).toBe('provider');
    expect(() =>
      imageOfferSettings('shop', { ...gateway, SHOPGATE_IMAGE_SHOP_OPTIONS: JSON.stringify([extra]) }),
    ).toThrow();
  });

  it('uses the frozen quality in multipart edits', async () => {
    const transport = vi.fn<typeof fetch>(async () => Response.json({}, { status: 400 }));
    const plan: Plan = {
      id: 'edit',
      seriesId: 'series',
      parentId: 'base',
      version: null,
      purpose: 'detail',
      referenceIds: [],
      instructions: 'refine',
      prompt: 'refine',
      size: '1024x1536',
      model: 'gpt-image-1',
      quality: 'medium',
      provider: 'openai-images',
      upstreamId: null,
      estimateCents: 30,
      capCents: 40,
      actualCents: null,
      receiptId: null,
      disputedCents: null,
      state: 'quoted',
      message: null,
      createdAt: '',
      expiresAt: '',
    };
    const bytes = await sharp({ create: { width: 20, height: 24, channels: 3, background: '#fff' } })
      .png()
      .toBuffer();
    await openAIImages('offline-only', transport).submit(plan, [], { bytes, mime: 'image/png' });
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0];
    expect(String(url)).toBe('https://api.openai.com/v1/images/edits');
    const form = init?.body as FormData;
    expect(form.get('quality')).toBe('medium');
    expect(form.get('model')).toBe(plan.model);
    expect(form.get('size')).toBe(plan.size);
    expect(form.getAll('image[]')).toHaveLength(1);
  });

  it('compacts earlier receipts while protecting the current instruction and selected skills', () => {
    expect(workspaceContextManager(undefined, 64_000, 256)).toBeUndefined();
    expect(workspaceContextManager('off', 64_000, 256)).toBeUndefined();
    const definition = {
      name: 'n',
      purpose: 'p',
      prompt: 's',
      model: PI_AGENT_DEFAULT_MODEL,
      maxTurns: 2,
      capabilities: [],
    };
    const input = { instruction: 'current instruction', context: 'current material' };
    const base = executionMessages(
      { ...definition, compression: 'early' },
      input,
      'execution',
      {},
      'selected skill',
    );
    const messages: PiAgentMessage[] = [
      ...base,
      { role: 'assistant', content: null, toolCalls: [{ id: 'old', name: 'lookup', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'old', name: 'lookup', content: 'x'.repeat(14_000) },
      { role: 'assistant', content: null, toolCalls: [{ id: 'new', name: 'lookup', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'new', name: 'lookup', content: 'fresh evidence' },
    ];
    const early = workspaceContextManager('early', 64_000, 256)!.prepare(messages);
    expect(early.compaction.applied).toBe(true);
    expect(early.messages[1]).toEqual(base[1]);
    expect(base[1].content).toContain('current instruction');
    expect(base[1].content).toContain('selected skill');
    expect(early.messages.at(-1)).toEqual(messages.at(-1));
    expect(workspaceContextManager('balanced', 64_000, 256)!.prepare(messages).compaction.applied).toBe(
      false,
    );
    expect(workspaceContextManager('balanced', 4096, 256)!.prepare(base).estimate.inputBudgetTokens).toBe(
      4096,
    );
  });
});
