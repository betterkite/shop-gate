import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { extractDocument } from './files';
import {
  attachmentSelection,
  maxChatFileBytes,
  sameSelection,
  type AttachmentMaterial,
} from './file-contracts';
import { conversationContext } from './context';

describe('private chat file materials', () => {
  it.each([
    ['notes.txt', 'text/plain', '行一\r\n行二', '行一\n行二'],
    ['ledger.csv', 'text/csv', 'sku,销售额\r\n"x,y",8', 'sku,销售额\n"x,y",8'],
    ['plan.md', 'text/markdown', '# 计划\n**本周**', '# 计划\n**本周**'],
    ['row.JSON', 'application/json', '{"row":[1,2]}', '{"row":[1,2]}'],
  ])('decodes a bounded UTF-8 extract for %s', (name, mime, raw, expected) => {
    expect(extractDocument(name, Buffer.from(raw))).toEqual({
      name,
      mime,
      excerpt: expected,
      clipped: false,
    });
  });

  it('rejects invalid filenames, binary or oversized data and malformed JSON', () => {
    for (const name of ['../r.txt', 'foo\\bar.md', 'a\u202etxt.csv', 'file.html'])
      expect(() => extractDocument(name, Buffer.from('hello'))).toThrow();
    for (const bytes of [
      Buffer.alloc(0),
      Buffer.from([0xff]),
      Buffer.from('hello\0'),
      Buffer.alloc(maxChatFileBytes + 1),
    ])
      expect(() => extractDocument('a.txt', bytes)).toThrow();
    expect(() => extractDocument('x.json', Buffer.from('{'))).toThrow();
    const result = extractDocument('long.txt', Buffer.from('x'.repeat(2399) + '🛍 more'));
    expect(result.clipped).toBe(true);
    expect(result.excerpt.isWellFormed()).toBe(true);
  });

  it('bounds the serialized context for four escaped documents, preserving the goal, roles and valid code points', () => {
    const materials: AttachmentMaterial[] = Array.from({ length: 4 }, (_, i) => ({
      kind: 'file',
      id: randomUUID(),
      name: '"'.repeat(110) + i + '.txt',
      sizeBytes: 10000,
      mime: 'text/plain',
      excerpt: '🦚\n"\\'.repeat(500),
      clipped: true,
    }));
    const brief = { goal: '"'.repeat(600), acceptance: '\\'.repeat(600) };
    const pair = { question: '用户历史'.repeat(1500), answer: '智能体的历史回答'.repeat(1200) };
    const raw = conversationContext([pair], brief, materials);
    expect(raw.length).toBeLessThanOrEqual(8000);
    const frozen = JSON.parse(raw);
    expect(frozen.intent).toEqual(brief);
    expect(frozen.messages.map((v: { role: string }) => v.role)).toEqual(['user', 'assistant']);
    expect(frozen.attachments).toHaveLength(4);
    for (const item of frozen.attachments) {
      expect(item.excerpt.length).toBeGreaterThan(0);
      expect(item.excerpt.isWellFormed()).toBe(true);
      expect(item.truncated).toBe(true);
    }
    expect(JSON.parse(conversationContext([]))).toEqual({ messages: [] });
  });

  it('accepts only unique ordered opaque IDs and counts a change in order or selection as a different request', () => {
    const a = { kind: 'file' as const, id: randomUUID() },
      b = { kind: 'reference' as const, id: randomUUID() };
    expect(attachmentSelection.parse([a, b])).toEqual([a, b]);
    expect(sameSelection([], undefined)).toBe(true);
    expect(attachmentSelection.parse([{...b,readPixels:true}])).toEqual([{...b,readPixels:true}]);
    expect(sameSelection([b], [{...b,readPixels:true}])).toBe(false);
    expect(attachmentSelection.safeParse([{...a,readPixels:true}]).success).toBe(false);
    expect(sameSelection([a, b], [b, a])).toBe(false);
    for (const value of [
      [a, a],
      [{ ...a, workspaceId: 'another' }],
      [{ ...a, url: 'https://unregistered.invalid' }],
      Array.from({ length: 5 }, () => ({ kind: 'file', id: randomUUID() })),
    ])
      expect(attachmentSelection.safeParse(value).success).toBe(false);
  });
});
