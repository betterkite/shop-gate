import { z } from 'zod';
import { assetHref, type ReferenceInfo } from '@/lib/workbench/images/contracts';

export const maxChatFiles = 4;
export const maxChatFileBytes = 1024 * 1024;
export const documentMimes = {
  txt: 'text/plain',
  csv: 'text/csv',
  md: 'text/markdown',
  json: 'application/json',
} as const;
const attachmentRef = z.strictObject({ kind: z.enum(['file', 'reference']), id: z.uuid() });
export const attachmentSelection = z
  .array(attachmentRef)
  .max(maxChatFiles)
  .refine((refs) => new Set(refs.map((r) => r.kind + '/' + r.id)).size === refs.length);
export type AttachmentRef = z.infer<typeof attachmentRef>;
export type ChatAttachment = AttachmentRef & {
  name: string;
  mime: string;
  sizeBytes: number;
  width?: number;
  height?: number;
};
export type AttachmentMaterial = ChatAttachment & { excerpt?: string; clipped?: boolean };

export function toRef({ kind, id }: AttachmentRef): AttachmentRef {
  return { kind, id };
}

export function sameSelection(saved: AttachmentRef[], refs: AttachmentRef[] = []) {
  return (
    saved.length === refs.length && saved.every((r, i) => r.id === refs[i].id && r.kind === refs[i].kind)
  );
}

export function documentType(name: string) {
  const ext = name.split('.').at(-1)?.toLowerCase();
  return name.includes('.') && ext && Object.hasOwn(documentMimes, ext)
    ? documentMimes[ext as keyof typeof documentMimes]
    : null;
}
export function chatFileHref(workspaceId: string, ref: AttachmentRef, download = false) {
  if (ref.kind === 'reference') return assetHref(workspaceId, ref.id, 'reference', download);
  return (
    '/api/workbench/chat/files/' +
    encodeURIComponent(ref.id) +
    '?' +
    new URLSearchParams({ workspace_id: workspaceId, ...(download && { download: '1' }) })
  );
}

export function asChatImage(r: ReferenceInfo): ChatAttachment {
  return {
    kind: 'reference',
    id: r.id,
    name: '参考图 ' + r.id.slice(0, 8),
    mime: r.mime,
    sizeBytes: r.sizeBytes,
    width: r.width,
    height: r.height,
  };
}
