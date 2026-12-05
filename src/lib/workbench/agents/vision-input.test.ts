import { describe, expect, it } from 'vitest';
import { prepareVisionRequest } from '@/lib/workbench/chat/vision';
import { anthropicBody, responsesBody } from './protocols';
import { withImageInput } from './vision-input';

describe('authorized image dispatch', () => {
  const model = 'anthropic-messages:fixture';
  const request = {
    model,
    messages: [
      { role: 'user' as const, content: '检查材料' },
      { role: 'user' as const, content: '技能说明' },
    ],
  };
  const scope = { workspaceId: 'account:x', actorId: 'x', turnId: 'unused', claimId: 'unused' };
  it('serializes an authorized thumbnail once in each native protocol while ordinary JSON stays text-only', () => {
    const prepared = withImageInput(request, {
      mode: 'thumbnails',
      images: [{ id: 'ref-fixture', jpeg: 'BASE64_FIXTURE' }],
    });
    expect(JSON.stringify(prepared)).not.toContain('BASE64_FIXTURE');
    expect(responsesBody(prepared, 'fixture').input[0]).toMatchObject({
      role: 'user',
      content: [
        { type: 'input_text', text: '检查材料' },
        { type: 'input_text', text: '参考图 ref-fixture' },
        { type: 'input_image', image_url: 'data:image/jpeg;base64,BASE64_FIXTURE', detail: 'low' },
      ],
    });
    const blocks = anthropicBody(prepared, 'fixture').messages.flatMap((m) => m.content);
    expect(blocks.filter((b) => b.type === 'image')).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'BASE64_FIXTURE' } },
    ]);
    expect(JSON.stringify(responsesBody(request, 'fixture'))).not.toContain('input_image');
  });
  it('uses an explicit text limitation for a text fallback or a cost-capped attempt', async () => {
    for (const [provider, capped] of [
      ['openai', false],
      ['anthropic-messages', true],
    ] as const) {
      const actual = await prepareVisionRequest(scope, request, { model, provider, attempt: 2 }, capped);
      expect(JSON.stringify(actual.messages)).toContain('本次只提供图片参考编号与尺寸');
      expect(
        anthropicBody(actual, 'fixture')
          .messages.flatMap((m) => m.content)
          .some((b) => b.type === 'image'),
      ).toBe(false);
    }
  });
});
