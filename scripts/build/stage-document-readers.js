const fs = require('node:fs/promises');
const path = require('node:path');

// The readers run as child processes. Their ESM worker and font data cannot be
// inferred by Next's server chunk trace. Copy the explicit runtime assets only.
async function stageDocumentReaders(root, target) {
  const documents = 'src/lib/workbench/documents';
  for (const name of ['extract.py', 'read-pdf.mjs']) {
    const dest = path.join(target, documents, name);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(path.join(root, documents, name), dest);
  }
  const assets = {
    'pdfjs-dist': [
      'package.json',
      'LICENSE',
      'legacy/build/pdf.mjs',
      'legacy/build/pdf.worker.mjs',
      'cmaps',
      'standard_fonts',
    ],
    '@napi-rs/canvas': ['package.json', 'LICENSE', 'geometry.js'],
  };
  for (const [pkg, files] of Object.entries(assets)) {
    const source = path.dirname(require.resolve(pkg + '/package.json', { paths: [root] }));
    for (const file of files) {
      const dest = path.join(target, 'node_modules', pkg, file);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.cp(path.join(source, file), dest, { recursive: true, force: true });
    }
  }
}
module.exports = { stageDocumentReaders };
