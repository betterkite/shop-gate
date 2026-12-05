import Link from 'next/link';
import { headers } from 'next/headers';
import { requireWorkbenchAccess, WorkbenchProblem } from '@/lib/workbench/access';
import { fileGroups, fileLinks, workspaceFiles, type Group } from '@/lib/workbench/files/store';
import { workbenchHref } from '@/lib/workbench/navigation';

export const metadata = { title: '空间文件 · Shop Gate' };
type Params = { workspace_id?: string; group?: string; q?: string; page?: string };
export default async function WorkbenchFiles({ searchParams }: { searchParams: Promise<Params> }) {
  const p = await searchParams;
  try {
    const s = await requireWorkbenchAccess(await headers(), p.workspace_id);
    const page = Number(p.page || 1),
      q = (p.q ?? '').trim();
    if (
      !Number.isInteger(page) ||
      page < 1 ||
      page > 100000 ||
      q.length > 120 ||
      (p.group && !Object.hasOwn(fileGroups, p.group))
    )
      throw new WorkbenchProblem(422, '请核对筛选条件或页码。');
    const { rows, more } = await workspaceFiles(s, q, (p.group || undefined) as Group | undefined, page);
    const url = (n: number) =>
      '/workbench/files?' +
      new URLSearchParams({ workspace_id: s.workspaceId, q, group: p.group ?? '', page: String(n) });
    const field = 'rounded-md border bg-background px-3 py-2';
    return (
      <main className="mx-auto max-w-5xl space-y-5">
        <h1 className="text-3xl font-semibold">空间文件</h1>
        <p className="text-muted-foreground">
          查看已发布的团队文档，以及你在这个空间上传的对话文件、参考图和生成的图片。
        </p>
        <form className="flex flex-wrap items-end gap-3 text-sm">
          <input type="hidden" name="workspace_id" value={s.workspaceId} />
          <label className="grid gap-1">
            文件类型
            <select className={field} name="group" defaultValue={p.group ?? ''}>
              <option value="">全部</option>
              {Object.entries(fileGroups).map(([k, label]) => (
                <option key={k} value={k}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="grid gap-1">
            文件名称
            <input className={field} name="q" defaultValue={q} maxLength={120} />
          </label>
          <button className={field}>查找文件</button>
        </form>
        <div className="flex flex-wrap gap-4 text-sm text-primary">
          {[
            ['chat', '上传对话文件'],
            ['images', '上传参考图'],
            ['library', '管理团队文档'],
            ['projects', '查看项目文件和成果'],
          ].map(([path, label]) => (
            <Link key={path} href={workbenchHref('/workbench/' + path, s.workspaceId)}>
              {label}
            </Link>
          ))}
        </div>
        {rows.length ? (
          <ul className="divide-y rounded-xl border bg-card">
            {rows.map((f) => {
              const links = fileLinks(s.workspaceId, f);
              return (
                <li key={f.kind + f.id} className="flex flex-wrap items-center justify-between gap-3 p-4">
                  <div>
                    <h2 className="break-all font-semibold">{f.name}</h2>
                    <p className="text-sm text-muted-foreground">
                      {fileGroups[f.kind]}
                      {f.version ? ' · 第 ' + f.version + ' 版' : ''} · {Math.ceil(f.bytes / 1024)} KiB
                    </p>
                  </div>
                  <div className="flex gap-3 text-sm text-primary">
                    <a href={links.view} target="_blank" rel="noreferrer">
                      预览
                    </a>
                    <a href={links.download} download>
                      下载
                    </a>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="rounded-xl border p-4">没有符合条件的文件。</p>
        )}
        {(page > 1 || more) && (
          <nav aria-label="空间文件分页" className="flex gap-4 text-sm text-primary">
            {page > 1 && (
              <Link scroll={false} href={url(page - 1)}>
                上一页
              </Link>
            )}
            <span>第 {page} 页</span>
            {more && (
              <Link scroll={false} href={url(page + 1)}>
                下一页
              </Link>
            )}
          </nav>
        )}
      </main>
    );
  } catch (error) {
    if (error instanceof WorkbenchProblem) return <p role="alert">{error.message}</p>;
    throw error;
  }
}
