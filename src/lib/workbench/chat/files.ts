import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { acquireQuotaAdvisoryLock } from '@/lib/quota/locking';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { listReferences } from '@/lib/workbench/images/assets';
import type { ReferenceInfo } from '@/lib/workbench/images/contracts';
import type { Scope } from './contracts';
import {
  asChatImage,
  attachmentSelection,
  documentType,
  maxChatFileBytes,
  type AttachmentMaterial,
  type AttachmentRef,
  type ChatAttachment,
} from './file-contracts';

const missing = () => new WorkbenchProblem(404, '当前账号在此工作空间找不到该附件。');
const fields = Prisma.sql`id,'file'::text AS kind,name,mime,size_bytes AS "sizeBytes"`;
const owner = (s: Scope) => Prisma.sql`workspace_id=${s.workspaceId} AND actor_id=${s.actorId}`;

export function extractDocument(rawName: string, bytes: Buffer) {
  const name = rawName.normalize('NFC').trim();
  if (
    !name ||
    name.length > 120 ||
    !name.isWellFormed() ||
    /[/\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(name)
  )
    throw new WorkbenchProblem(422, '文件名无效。');
  const mime = documentType(name);
  if (!mime) throw new WorkbenchProblem(415, '支持 TXT、CSV、Markdown 和 JSON 文本。');
  if (!bytes.length || bytes.length > maxChatFileBytes)
    throw new WorkbenchProblem(413, '文本附件须为 1 字节至 1 MiB。');
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new WorkbenchProblem(422, '文本附件需要 UTF-8 编码。');
  }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/u.test(text))
    throw new WorkbenchProblem(422, '文本附件含有二进制控制字符。');
  if (mime === 'application/json') {
    try {
      JSON.parse(text);
    } catch {
      throw new WorkbenchProblem(422, 'JSON 文件格式无效。');
    }
  }
  // Preserve CSV quoting/headers and Markdown source. Keep only a bounded, UTF-8 decoded
  // prefix as model material. Preview/download return the original authenticated bytes.
  const normalized = text.replace(/\r\n?/g, '\n');
  let excerpt = normalized.slice(0, 2400);
  if (/[\uD800-\uDBFF]$/.test(excerpt)) excerpt = excerpt.slice(0, -1);
  return { name, mime, excerpt, clipped: excerpt.length < normalized.length };
}

export async function saveChatFile(s: Scope, rawName: string, bytes: Buffer) {
  const { name, mime, excerpt, clipped } = extractDocument(rawName, bytes);
  const digest = createHash('sha256').update(bytes).digest('hex');
  return prisma.$transaction(async (tx) => {
    await acquireQuotaAdvisoryLock(tx, 'chat-files', JSON.stringify([s.workspaceId, s.actorId]));
    const [old] = await tx.$queryRaw<ChatAttachment[]>`SELECT ${fields} FROM workbench_chat_files
      WHERE ${owner(s)} AND name=${name} AND digest=${digest}`;
    if (old) return old;
    const [usage] = await tx.$queryRaw<
      { n: number; bytes: bigint }[]
    >`SELECT count(*)::int AS n,COALESCE(sum(size_bytes),0) AS bytes
      FROM workbench_chat_files WHERE ${owner(s)}`;
    if (usage.n >= 128 || Number(usage.bytes) + bytes.length > 32 * 1024 * 1024)
      throw new WorkbenchProblem(409, '个人对话文件已满，请先移除未使用的文件。');
    const [file] = await tx.$queryRaw<ChatAttachment[]>`INSERT INTO workbench_chat_files
      (id,workspace_id,actor_id,name,mime,content,excerpt,clipped,digest) VALUES
      (${randomUUID()},${s.workspaceId},${s.actorId},${name},${mime},${bytes},${excerpt},${clipped},${digest}) RETURNING ${fields}`;
    return file;
  });
}

export async function chatFileChoices(s: Scope) {
  const [files, refs] = await Promise.all([
    prisma.$queryRaw<
      ChatAttachment[]
    >`SELECT ${fields} FROM workbench_chat_files WHERE ${owner(s)} ORDER BY created_at DESC,id`,
    listReferences(s),
  ]);
  return [...files, ...refs.map(asChatImage)];
}

export async function readChatFile(s: Scope, id: string) {
  const [file] = await prisma.$queryRaw<
    { name: string; mime: string; content: Uint8Array }[]
  >`SELECT name,mime,content
    FROM workbench_chat_files WHERE ${owner(s)} AND id=${id}`;
  if (!file) throw missing();
  return file;
}

export async function removeUnusedFile(s: Scope, id: string) {
  return prisma.$transaction(async (tx) => {
    const [file] = await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM workbench_chat_files WHERE ${owner(s)} AND id=${id} FOR UPDATE`;
    if (!file) throw missing();
    const match = JSON.stringify([{ kind: 'file', id }]);
    const changed = await tx.$executeRaw`DELETE FROM workbench_chat_files WHERE id=${id}
      AND NOT EXISTS (SELECT 1 FROM workbench_chat_turns WHERE ${owner(s)} AND attachments @> ${match}::jsonb)
      AND NOT EXISTS (SELECT 1 FROM workbench_chat_continuations WHERE ${owner(s)} AND status='pending' AND attachments @> ${match}::jsonb)`;
    if (!changed) throw new WorkbenchProblem(409, '此附件用于对话或待处理提问，请保留原件。');
  });
}

export async function resolveChatFiles(
  tx: Prisma.TransactionClient,
  s: Scope,
  refs: AttachmentRef[] = [],
): Promise<AttachmentMaterial[]> {
  if (!refs.length) return [];
  attachmentSelection.parse(refs);
  const docs = refs.filter((r) => r.kind === 'file').map((r) => r.id);
  const images = refs.filter((r) => r.kind === 'reference').map((r) => r.id);
  const files = docs.length
    ? await tx.$queryRaw<AttachmentMaterial[]>`SELECT ${fields},excerpt,clipped FROM workbench_chat_files
    WHERE ${owner(s)} AND id IN (${Prisma.join(docs)}) FOR SHARE`
    : [];
  const references = images.length
    ? await tx.$queryRaw<ReferenceInfo[]>`SELECT id,mime,width,height,size_bytes AS "sizeBytes"
    FROM workbench_image_references WHERE ${owner(s)} AND id IN (${Prisma.join(images)}) FOR SHARE`
    : [];
  const available = [...files, ...references.map(asChatImage)];
  return refs.map((ref) => {
    const item = available.find((a) => a.kind === ref.kind && a.id === ref.id);
    if (!item) throw missing();
    return item;
  });
}

export function descriptors(materials: AttachmentMaterial[]): ChatAttachment[] {
  return materials.map(({ kind, id, name, mime, sizeBytes, width, height }) => ({
    kind,
    id,
    name,
    mime,
    sizeBytes,
    ...(width && height ? { width, height } : {}),
  }));
}
