import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { stageDocumentReaders } from '../../../../scripts/build/stage-document-readers';
import { pdfFixture } from './report-fixtures.test-support';

it('reads PDF pages from staged release assets with no system tools or checkout modules on the search path', async () => {
  const target = await mkdtemp(path.join(tmpdir(), 'shopgate-staged-pdf-'));
  try {
    await stageDocumentReaders(process.cwd(), target);
    const script = path.join(target, 'src/lib/workbench/documents/read-pdf.mjs');
    const output = await new Promise<string>((resolve, reject) => {
      const child = execFile(
        process.execPath,
        [script],
        {
          cwd: target,
          env: { NODE_ENV: 'test', PATH: '', SHOPGATE_DOCUMENT_PYTHON: 'missing-interpreter' },
          timeout: 15000,
        },
        (err, stdout) => (err ? reject(err) : resolve(stdout)),
      );
      child.stdin!.end(pdfFixture(['invoice', '', 'SKU-938']));
    });
    expect(JSON.parse(output)).toEqual([
      { page: 1, text: 'invoice' },
      { page: 3, text: 'SKU-938' },
    ]);
  } finally {
    await rm(target, { recursive: true, force: true });
  }
}, 20000);
