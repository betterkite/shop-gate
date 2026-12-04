import { MAX_BYTES, SNIPPET_LENGTH } from './types';

export class LibraryError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
export const missing = () => new LibraryError(404, '当前工作区没有这个资料版本。');

function validText(value: unknown, maxBytes: number): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    Buffer.byteLength(value) <= maxBytes &&
    value.isWellFormed() &&
    !Array.from(value).some((c) => {
      const code = c.codePointAt(0)!;
      return (code < 32 && ![9, 10, 13].includes(code)) || code === 127;
    })
  );
}
export function content(title: unknown, text: unknown) {
  if (!validText(title, 600) || title.trim().length > 150 || /[\r\n\t]/.test(title)) {
    throw new LibraryError(400, '标题需为 1 到 150 个字符的单行文本。');
  }
  if (!validText(text, MAX_BYTES)) throw new LibraryError(400, '正文需为非空 UTF-8 文本，最大 256 KiB。');
  return { title: title.trim(), text };
}
export function importName(name: string | null) {
  if (!validText(name, 200) || /[\\/\r\n\t]/.test(name) || name === '.' || name === '..') {
    throw new LibraryError(400, '请使用有效的本地文档文件名。');
  }
  return name;
}
export function positiveVersion(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 2147483647) {
    throw new LibraryError(400, '版本号无效。');
  }
  return value;
}
export function parseVersionLabel(label: string) {
  if (/^\d+$/.test(label)) return positiveVersion(Number(label));
  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(label)) {
    return positiveVersion(label.split('.').reduce((result, part) => result * 1000 + Number(part), 0));
  }
  throw new LibraryError(400, '版本号无效。');
}
export function pageOffset(value: string | null) {
  const offset = Number(value || 0);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 2147483647)
    throw new LibraryError(400, '页码无效。');
  return offset;
}
export function queryTerms(query: string) {
  const phrase = query.slice(0, 200).replaceAll('\u0000', '').trim().toLowerCase().toWellFormed();
  if (!phrase) return [];
  const words = Array.from(new Intl.Segmenter('zh', { granularity: 'word' }).segment(phrase))
    .filter((s) => s.isWordLike && s.segment.length > 1)
    .map((s) => s.segment);
  return [...new Set([phrase, ...words])].slice(0, 8);
}
export function boundedSnippet(text: string, position = 0) {
  const start = Math.max(0, position - 48);
  return text.slice(start, start + SNIPPET_LENGTH).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '');
}
