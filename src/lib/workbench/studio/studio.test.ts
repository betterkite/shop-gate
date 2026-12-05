import { crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { bundleSchema, maxBundleBytes, maxFileBytes, validPath } from './contracts';
import { fromImported, fromTemplate } from './templates';
import { previewDocument, previewSandbox } from './preview';
import { sourceZip } from './archive';
import { importablePath } from './import';

describe('application studio file contract', () => {
  it.each(['blank', 'dashboard', 'landing'] as const)(
    'opens the %s template with an existing HTML entry',
    (name) => {
      const bundle = bundleSchema.parse(fromTemplate(name));
      expect(bundle.files.find((f) => f.path === bundle.entry)?.content).toContain('<main>');
    },
  );
  it('preserves imported directory structure and gives a data-only result an entry', () => {
    const data = { path: 'data_file/final/日销售.csv', content: '门店,订单\n南区,7' };
    const bundle = fromImported([data]);
    expect(bundle.files).toContainEqual(data);
    expect(bundle.files[0].content).toContain(data.path);
    const html = { path: 'public/reports/index.html', content: '<h1>周报</h1>' };
    expect(fromImported([data, html]).entry).toBe(html.path);
    expect(importablePath(data.path)).toBe(true);
    expect(importablePath('lib/internal.js')).toBe(false);
    expect(importablePath('public/reports/credentials.json')).toBe(false);
  });
  it.each([
    '../index.html',
    '/index.html',
    'a\\b.js',
    'a//b.css',
    '.git/a.json',
    'x%2fy.js',
    'aux.csv',
    'public/node_modules/a.js',
    'index.html.',
    'bundle.zip',
    'db.sql',
    'script.js\n',
  ])('rejects nonportable or non-source path %j', (path) => expect(validPath(path)).toBe(false));
  it('checks UTF-8 bytes, NULs, case collisions and file-directory collisions before preview or ZIP', () => {
    const make = (files: { path: string; content: string }[]) => ({
      entry: 'index.html',
      files: [{ path: 'index.html', content: '' }, ...files],
    });
    for (const files of [
      [{ path: 'style.css', content: '测'.repeat(Math.ceil(maxFileBytes / 3) + 1) }],
      [{ path: 'data.csv', content: 'a\0b' }],
      [{ path: 'INDEX.HTML', content: '' }],
      [{ path: 'index.html/test.js', content: '' }],
      Array.from({ length: 25 }, (_, i) => ({ path: i + '.js', content: '' })),
      Array.from({ length: 5 }, (_, i) => ({ path: i + '.js', content: 'x'.repeat(maxBundleBytes / 4) })),
    ]) {
      expect(bundleSchema.safeParse(make(files)).success).toBe(false);
      expect(() => sourceZip(make(files))).toThrow();
    }
  });
  it('contains authored text in the opaque child and applies separate navigation and resource policies', () => {
    const bundle = fromTemplate('blank');
    bundle.files[0].content += '<p>literal &lt;/script&gt;</p>';
    const outer = previewDocument(bundle);
    expect(previewSandbox).toBe('allow-scripts');
    expect(outer).toContain('sandbox="allow-scripts"');
    expect(outer).toContain('frame-src data:');
    expect(outer).not.toContain('allow-same-origin');
    expect(outer).not.toContain(bundle.files[0].content);
    const encoded = outer.match(/base64,([A-Za-z0-9+/=]+)"/)?.[1] ?? '';
    const inner = Buffer.from(encoded, 'base64').toString();
    expect(inner).toContain("connect-src 'none'");
    expect(inner).toContain("frame-src 'none'");
    expect(inner).toContain("form-action 'none'");
    const payload = inner.match(/id="bundle">([^<]*)<\/script>/)?.[1];
    expect(JSON.parse(payload ?? 'null')).toEqual(bundle);
  });
  it('emits deterministic STORE records, valid UTF-8 names, CRCs, and central offsets', () => {
    const bundle = fromImported([{ path: 'public/日表.csv', content: '日期,收入\n周一,0' }]);
    const zip = Buffer.from(sourceZip(bundle));
    expect(Buffer.from(sourceZip(bundle))).toEqual(zip);
    const end = zip.length - 22;
    expect(zip.readUInt32LE(end)).toBe(0x06054b50);
    expect(zip.readUInt16LE(end + 10)).toBe(bundle.files.length);
    let central = zip.readUInt32LE(end + 16);
    const directoryStart = central;
    let pos = 0;
    for (const f of bundle.files) {
      expect(zip.readUInt32LE(central)).toBe(0x02014b50);
      expect(zip.readUInt32LE(central + 42)).toBe(pos);
      expect(zip.readUInt32LE(pos)).toBe(0x04034b50);
      expect(zip.readUInt16LE(pos + 6)).toBe(0x800);
      expect(zip.readUInt16LE(pos + 8)).toBe(0);
      const size = zip.readUInt32LE(pos + 18),
        nameBytes = zip.readUInt16LE(pos + 26);
      expect(zip.subarray(pos + 30, pos + 30 + nameBytes).toString()).toBe(f.path);
      expect(zip.subarray(central + 46, central + 46 + nameBytes).toString()).toBe(f.path);
      expect(zip.readUInt32LE(pos + 14)).toBe(crc32(Buffer.from(f.content)));
      expect(zip.subarray(pos + 30 + nameBytes, pos + 30 + nameBytes + size).toString()).toBe(f.content);
      central += 46 + nameBytes;
      pos += 30 + nameBytes + size;
    }
    expect(pos).toBe(directoryStart);
    expect(central).toBe(end);
  });
});
