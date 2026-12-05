import { describe, expect, it, vi } from 'vitest';
import { binaryRows, indexedText } from './binary';
import { documentRows, locate, reportSnippet } from './locations';
import { pdfFixture, workbookFixture } from './report-fixtures.test-support';

describe('located report content', () => {
  it('numbers CSV records through escaped quotes, embedded newlines and the last wide record', () => {
    const csv =
      '\uFEFF订单,备注\r\n"a,""b""","上\n下"\r\n\r\n' +
      'x,0\r\n'.repeat(1500) +
      'tail,' +
      'a'.repeat(500) +
      'UNIQUE-156';
    const latest = locate(documentRows('report.csv', csv), { tail: true });
    expect(latest).toHaveLength(4);
    expect(latest.at(-1)?.location).toBe('第 1504 行');
    expect(reportSnippet('report.csv', csv, ['unique-156'])).toEqual({
      location: '第 1504 行',
      text: '第 1504 行 · ' + 'a'.repeat(48) + 'UNIQUE-156',
    });
    expect(locate(documentRows('report.csv', csv), { position: 2 })).toEqual([
      { location: '第 2 行', text: '"a,""b""","上\n下"' },
    ]);
    expect(locate(documentRows('tab.tsv', 'a\t"one\ntwo"\r\nb\t3'), { position: 2 })).toEqual([
      { location: '第 2 行', text: 'b\t3' },
    ]);
  });

  it('follows sheet relationships, preserves real cell and row addresses, and reads cached values only', async () => {
    const rows = await binaryRows('xlsx', workbookFixture());
    expect(rows).toEqual([
      { sheet: '汇总', row: 1, text: 'A1=汇总' },
      { sheet: '订单', row: 310, text: 'B310=订单末项 | C310=3 | D310=（公式无缓存值）' },
    ]);
    const indexed = indexedText(rows, 4096);
    expect(locate(documentRows('report.xlsx', indexed), { sheet: '订单', position: 310 })).toEqual([
      { location: '工作表「订单」第 310 行', text: rows[1].text },
    ]);
    expect(() => indexedText(rows, 5)).toThrow();
  });

  it('retains PDF page numbers across a blank page and explicitly rejects a PDF without text', async () => {
    expect(await binaryRows('pdf', pdfFixture(['first page', '', 'ORD-9']))).toEqual([
      { page: 1, text: 'first page' },
      { page: 3, text: 'ORD-9' },
    ]);
    await expect(binaryRows('pdf', pdfFixture(['']))).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('文字层'),
    });
    await expect(binaryRows('pdf', pdfFixture(Array.from({ length: 201 }, () => 'x')))).rejects.toMatchObject(
      { status: 413 },
    );
  });

  it('reads a PDF through the normal entry point with an unavailable Python interpreter', async () => {
    const previous = process.env.SHOPGATE_DOCUMENT_PYTHON;
    vi.stubEnv('SHOPGATE_DOCUMENT_PYTHON', 'shopgate-missing-python-for-pdf-fixture');
    try {
      expect(await binaryRows('pdf', pdfFixture(['standalone reader']))).toEqual([
        { page: 1, text: 'standalone reader' },
      ]);
      await expect(binaryRows('pdf', Buffer.from('%PDF-invalid'))).rejects.toMatchObject({ status: 422 });
    } finally {
      if (previous === undefined) delete process.env.SHOPGATE_DOCUMENT_PYTHON;
      else process.env.SHOPGATE_DOCUMENT_PYTHON = previous;
    }
  });

  it('rejects excessive raw and expanded bytes, DTDs, invalid containers and canceled reads', async () => {
    await expect(binaryRows('xlsx', Buffer.alloc(1024 * 1024 + 1))).rejects.toMatchObject({ status: 413 });
    await expect(
      binaryRows('xlsx', workbookFixture({ 'unused.xml': 'a'.repeat(6 * 1024 * 1024 + 1) })),
    ).rejects.toMatchObject({ status: 413 });
    await expect(
      binaryRows(
        'xlsx',
        workbookFixture({ 'xl/workbook.xml': '<!DOCTYPE a [<!ENTITY x "bad">]><workbook/>' }),
      ),
    ).rejects.toMatchObject({ status: 422 });
    await expect(binaryRows('xlsx', Buffer.from('not an archive'))).rejects.toMatchObject({ status: 422 });
    await expect(binaryRows('pdf', Buffer.from('%PDF-invalid'), AbortSignal.abort())).rejects.toBeDefined();
  });
});
