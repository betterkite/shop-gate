import { describe, expect, it } from 'vitest';
import { shippedCatalog, shippedDetail } from './shipped';
import { boundedSnippet, content, importName } from './validation';
import { MAX_BYTES, SNIPPET_LENGTH } from './types';
import { readText } from './http';

describe('library text boundaries', () => {
  it('counts UTF-8 bytes, preserves newlines and rejects control sequences and malformed Unicode', () => {
    const source = '金额\r\n\t😀';
    expect(content(' 备注 ', source)).toEqual({ title: '备注', text: source });
    for (const invalid of [' ', '坏\u0000数据', '\ud800', '额'.repeat(MAX_BYTES / 2)]) {
      expect(() => content('标题', invalid)).toThrow();
    }
    expect(() => importName('../a.txt')).toThrow();
    expect(importName('交接说明.md')).toBe('交接说明.md');
    const bounded = boundedSnippet('😀'.repeat(250) + 'needle' + '😀'.repeat(250), 500);
    expect(bounded).toContain('needle');
    expect(bounded.length).toBeLessThanOrEqual(SNIPPET_LENGTH);
    expect(bounded.isWellFormed()).toBe(true);
  });
  it('strictly decodes uploads and enforces the byte limit even without Content-Length', async () => {
    const request = (bytes: Uint8Array<ArrayBuffer>) =>
      new Request('http://localhost/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: bytes,
      });
    await expect(
      readText(request(new Uint8Array([0xc3, 0x28])), 'application/octet-stream'),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      readText(request(new Uint8Array(MAX_BYTES + 1)), 'application/octet-stream'),
    ).rejects.toMatchObject({ status: 413 });
    await expect(
      readText(request(new TextEncoder().encode('账本')), 'application/octet-stream'),
    ).resolves.toBe('账本');
  });
});
describe('product releases', () => {
  it('opens the locked skill Markdown and the previous registered release as distinct snapshots', async () => {
    const current = await shippedDetail('skill-commerce-metrics');
    expect(current?.source).toContain('SHA-256');
    expect(current?.versionLabel).toBe('1.2.0');
    expect(current?.versions.map((v) => v.versionLabel)).toContain('1.1.0');
    const old = await shippedDetail('skill-commerce-metrics', 1_001_000);
    expect(old?.text).toBeTruthy();
    expect(old?.text).not.toBe(current?.text);
    expect((await shippedCatalog()).filter((r) => r.kind === 'method').length).toBeGreaterThan(1);
  });
});
