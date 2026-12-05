export const kindLabels = {
  note: '知识笔记',
  document: '导入文档',
  skill: '内置技能',
  method: '经营方法',
} as const;
export const statusLabels = { draft: '草稿', reviewed: '已审核', published: '已发布' } as const;
export type LibraryKind = keyof typeof kindLabels;
export type LibraryStatus = keyof typeof statusLabels;
export type LibraryEntry = {
  id: string;
  title: string;
  kind: LibraryKind;
  version: number;
  versionLabel: string;
  status: LibraryStatus;
  text: string;
};
export type VersionInfo = Pick<LibraryEntry, 'title' | 'version' | 'versionLabel' | 'status'> & {
  author: string;
  createdAt: string;
  reviewer: string | null;
  reviewedAt: string | null;
  publisher: string | null;
  publishedAt: string | null;
};
export type LibraryDetail = LibraryEntry & {
  packageSha256?: string;
  source: string;
  filename: string | null;
  versions: VersionInfo[];
};
export const MAX_BYTES = 256 * 1024;
export const SNIPPET_LENGTH = 360;
export const PAGE_SIZE = 20;
export function referencePath(workspaceId: string, id: string, version: number) {
  return (
    '/workbench/library?' + new URLSearchParams({ workspace_id: workspaceId, id, version: String(version) })
  );
}
