import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { entries } from 'tar';
import { LibraryError } from '../validation';

export const archiveLimit = 5 * 1024 * 1024;
const invalid = () => new LibraryError(422, '请提供单一技能目录的 tgz 包，包含有效的 UTF-8 SKILL.md。');

export async function inspectArchive(archive: Uint8Array) {
  if (!archive.byteLength || archive.byteLength > archiveLimit) throw invalid();
  try {
    const tar = gunzipSync(archive, { maxOutputLength: 12 * 1024 * 1024 });
    // Pass plain ustar to the iterator, including archives with a leading PAX header.
    // This also excludes nested compressed streams from format auto-detection.
    if (
      !/^[A-Za-z0-9@._/-]/.test(tar.toString('latin1', 0, 1)) ||
      tar.toString('ascii', 257, 262) !== 'ustar'
    )
      throw invalid();
    const seen = new Set<string>();
    const files = new Set<string>();
    const parents = new Set<string>();
    const references: { name: string; text: string }[] = [];
    let root = '',
      markdown = '';
    for await (const item of entries(tar, { strict: true })) {
      const name = item.path.replace(/\/$/, '');
      const [folder, ...parts] = name.split('/');
      const canonical = name.normalize('NFC').toLowerCase();
      if (!root) root = folder;
      if (
        !/^[a-z0-9][a-z0-9-]{0,80}$/.test(root) ||
        folder !== root ||
        name.length > 300 ||
        /[\\\x00-\x1f]/.test(name) ||
        parts.some((part) => !part || part === '.' || part === '..') ||
        !['File', 'Directory'].includes(item.type) ||
        seen.has(canonical) ||
        seen.size >= 512
      )
        throw invalid();
      seen.add(canonical);
      const segments = canonical.split('/');
      let parent = '';
      for (const segment of segments.slice(0, -1)) {
        parent = parent ? parent + '/' + segment : segment;
        if (files.has(parent)) throw invalid();
        parents.add(parent);
      }
      if (item.type === 'File') {
        if (parents.has(canonical)) throw invalid();
        files.add(canonical);
      } else if (item.size !== 0) throw invalid();
      if (item.type !== 'File') continue;
      if (!parts.length || item.path.endsWith('/')) throw invalid();
      const path = parts.join('/');
      if (path === 'SKILL.md') {
        if (!item.size || item.size > 48 * 1024) throw invalid();
        markdown = new TextDecoder('utf-8', { fatal: true }).decode(await item.bytes());
        if (markdown.includes('\0') || !markdown.trim()) throw invalid();
      } else if (/^references\/.+\.md$/i.test(path) && item.size <= 4096) {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(await item.bytes());
        if (!text.includes('\0')) references.push({ name: path, text });
      }
    }
    if (!markdown.trim()) throw invalid();
    references.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const instructions = JSON.stringify({
      skill: root,
      instructions: markdown,
      references: references.slice(0, 2),
    });
    return {
      markdown,
      skillId: root,
      digest: createHash('sha256').update(archive).digest('hex'),
      instructions,
    };
  } catch {
    throw invalid();
  }
}

export async function readArchive(request: Request) {
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/gzip') throw invalid();
  const reader = request.body?.getReader();
  if (!reader) throw invalid();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > archiveLimit) {
        await reader.cancel();
        throw invalid();
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

export async function readArchiveFile(filename: string) {
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !stat.size || stat.size > archiveLimit) throw invalid();
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw invalid();
      offset += bytesRead;
    }
    if ((await file.stat()).size !== bytes.length) throw invalid();
    return bytes;
  } finally {
    await file.close();
  }
}
