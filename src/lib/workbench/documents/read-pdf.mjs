// A fresh process per untrusted PDF. Keep supervision off the parser's event loop.
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

const MiB = 1024 * 1024;
const invalid = 20,
  overLimit = 21,
  noText = 22,
  missingReader = 23;
const require = createRequire(import.meta.url);

class ReaderFailure extends Error {
  constructor(code) {
    super('PDF reader rejected input');
    this.code = code;
  }
}

// PDF.js can request a built-in CMap or standard font while decoding text. Only
// these local package assets can be read, irrespective of strings in the PDF.
class LocalFontData {
  async fetch({ kind, filename }) {
    const folder = kind === 'cMapUrl' ? 'cmaps' : kind === 'standardFontDataUrl' ? 'standard_fonts' : null;
    if (!folder || typeof filename !== 'string' || !/^[A-Za-z0-9_-]+\.(bcmap|pfb|ttf|otf)$/i.test(filename)) {
      throw new ReaderFailure(invalid);
    }
    const root = path.dirname(require.resolve('pdfjs-dist/package.json'));
    return new Uint8Array(await readFile(path.join(root, folder, filename)));
  }
}

async function extract(data) {
  // The text path only needs geometry. This JS implementation is available even
  // on hosts that exclude optional platform-specific canvas binaries.
  globalThis.DOMMatrix ??= require('@napi-rs/canvas/geometry.js').DOMMatrix;
  const { getDocument, VerbosityLevel } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({
    data,
    verbosity: VerbosityLevel.ERRORS,
    stopAtErrors: true,
    cMapPacked: true,
    BinaryDataFactory: LocalFontData,
    useWorkerFetch: false,
    isEvalSupported: false,
    useWasm: false,
    useSystemFonts: false,
    enableXfa: false,
    disableFontFace: true,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    maxImageSize: 0,
  });
  try {
    const pdf = await task.promise;
    if (pdf.numPages > 200) throw new ReaderFailure(overLimit);
    // A PDF encrypted with an empty password can open without PasswordException.
    const { info } = await pdf.getMetadata();
    if (info.EncryptFilterName) throw new ReaderFailure(invalid);
    let bytes = 0;
    let items = 0;
    const rows = [];
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number);
      const reader = page.streamTextContent().getReader();
      let fragments = [];
      function endLine() {
        const text = fragments
          .join('')
          .replace(/[\x00-\x1f\x7f]+/g, ' ')
          .trim();
        fragments = [];
        if (text) {
          if (rows.length >= 20000) throw new ReaderFailure(overLimit);
          rows.push({ page: number, text });
        }
      }
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          for (const item of value.items) {
            if (typeof item.str !== 'string') continue;
            bytes += Buffer.byteLength(item.str);
            if (bytes > MiB || ++items > 200000) throw new ReaderFailure(overLimit);
            if (item.str) fragments.push(item.str);
            if (item.hasEOL) endLine();
          }
        }
        endLine();
      } finally {
        reader.releaseLock();
        page.cleanup();
      }
    }
    if (!rows.length) throw new ReaderFailure(noText);
    return rows;
  } finally {
    await task.destroy();
  }
}

async function supervise() {
  const parts = [];
  let length = 0;
  for await (const part of process.stdin) {
    length += part.length;
    if (length > MiB) return overLimit;
    parts.push(part);
  }
  const bytes = Buffer.concat(parts);
  if (bytes.toString('latin1', 0, 5) !== '%PDF-') return invalid;
  const data = Uint8Array.from(bytes);
  const worker = new Worker(new URL(import.meta.url), {
    workerData: data,
    transferList: [data.buffer],
    stdout: true,
    stderr: true,
    resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16 },
  });
  // PDF.js diagnostics may include strings from the document. Only the bounded
  // JSON result is allowed on the pipe read by the application.
  worker.stdout.resume();
  worker.stderr.resume();
  const started = process.cpuUsage();
  const memory = setInterval(() => {
    const { user, system } = process.cpuUsage(started);
    if (process.memoryUsage.rss() > 384 * MiB || user + system > 5_000_000) process.exit(overLimit);
  }, 25);
  const wall = setTimeout(() => process.exit(overLimit), 12000);
  try {
    let result;
    const code = await new Promise((resolve, reject) => {
      worker.once('message', (message) => {
        result = message;
      });
      worker.once('error', reject);
      worker.once('exit', resolve);
    });
    if (code !== 0) return code;
    if (typeof result !== 'string') throw new Error('Reader exited without a result');
    if (Buffer.byteLength(result) > 4 * MiB) return overLimit;
    process.stdout.write(result);
    return 0;
  } finally {
    clearInterval(memory);
    clearTimeout(wall);
  }
}

try {
  if (isMainThread) process.exitCode = await supervise();
  else parentPort.postMessage(JSON.stringify(await extract(workerData)));
} catch (error) {
  if (error instanceof ReaderFailure) process.exitCode = error.code;
  else if (error?.code === 'ERR_WORKER_OUT_OF_MEMORY') process.exitCode = overLimit;
  else if (['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'].includes(error?.code))
    process.exitCode = missingReader;
  else if (['InvalidPDFException', 'FormatError', 'PasswordException'].includes(error?.name))
    process.exitCode = invalid;
  else process.exitCode = 1;
}
