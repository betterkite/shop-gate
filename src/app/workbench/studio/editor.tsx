'use client';

import { useEffect, useState, useTransition, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { studioHref } from '@/lib/workbench/projects/contracts';
import {
  bundleSchema,
  studioUrl,
  type Bundle,
  type Draft,
  type Snapshot,
  type VersionInfo,
} from '@/lib/workbench/studio/contracts';
import { Files } from './files';
import { ProjectTools } from './project-tools';
import { Preview } from './preview';
import { button, field, link, message, panel, primary, request, studioApi } from './client';

export function Shared({
  ws,
  share,
  selected,
}: {
  ws: string;
  share: string;
  selected: { title: string; version: number; bundle: Bundle };
}) {
  return (
    <main className="mx-auto max-w-7xl space-y-5">
      <Link className={link} href={studioUrl(ws)}>
        返回应用工坊
      </Link>
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-sm text-muted-foreground">工作空间共享 · 固定版本 v{selected.version}</p>
          <h1 className="mt-1 break-words text-3xl font-semibold">{selected.title}</h1>
        </div>
        <a className={button} href={studioApi(ws, { share }, true)} download>
          下载此版本 ZIP
        </a>
      </header>
      <div className={panel + ' grid gap-6 xl:grid-cols-2'}>
        <Files bundle={selected.bundle} />
        <Preview bundle={selected.bundle} start={false} />
      </div>
    </main>
  );
}
type Props = {
  ws: string;
  app: Draft;
  selected: Snapshot;
  history: VersionInfo[];
  offset: number;
  more: boolean;
  canEdit: boolean;
  canCreateProject?: boolean;
  canDeliver: boolean;
  assistant?: ReactNode;
};
export function Editor({ ws, app, selected, history, offset, more, canEdit, canCreateProject, canDeliver, assistant }: Props) {
  const router = useRouter();
  const [bundle, setBundle] = useState(selected.bundle),
    [title, setTitle] = useState(selected.title);
  const [busy, setBusy] = useState(false),
    [pending, transition] = useTransition(),
    [notice, setNotice] = useState('');
  const [readingFiles, setReadingFiles] = useState(false);
  const [share, setShare] = useState(app.share),
    [published, setPublished] = useState(app.published);
  const historical = selected.version !== app.head,
    editable = canEdit && !historical;
  const dirty =
    title !== selected.title ||
    bundle.entry !== selected.bundle.entry ||
    bundle.files.length !== selected.bundle.files.length ||
    bundle.files.some(
      (f, i) => f.path !== selected.bundle.files[i]?.path || f.content !== selected.bundle.files[i]?.content,
    );
  const locked = busy || pending || readingFiles;
  useEffect(() => {
    if (!dirty) return;
    function leave(e: BeforeUnloadEvent) {
      e.preventDefault();
      e.returnValue = '';
    }
    window.addEventListener('beforeunload', leave);
    return () => window.removeEventListener('beforeunload', leave);
  }, [dirty]);
  async function change(action: 'save' | 'restore' | 'publish' | 'revoke') {
    if (locked) return;
    setBusy(true);
    setNotice('');
    try {
      if (action === 'save' && !bundleSchema.safeParse(bundle).success)
        throw new Error('请核对文件路径和大小后重试。');
      const params =
        action === 'save'
          ? { base: app.head, title, bundle }
          : action === 'restore'
            ? { base: app.head, version: selected.version }
            : action === 'publish'
              ? { version: selected.version, previous: share }
              : { share };
      const result = await request<{ share?: string | null; version?: number }>(studioApi(ws), {
        action,
        id: app.id,
        ...params,
      });
      if (action === 'publish' || action === 'revoke') {
        setShare(result.share ?? null);
        setPublished(result.share ? selected.version : null);
        setNotice(result.share ? '这个固定版本已共享给当前空间。' : '共享已撤回。');
      } else {
        setNotice(action === 'restore' ? '已从所选版本创建新草稿。' : '已保存版本 v' + result.version + '。');
        transition(() => {
          router.replace(studioUrl(ws, { id: app.id }));
          router.refresh();
        });
      }
    } catch (e) {
      setNotice(message(e));
    } finally {
      setBusy(false);
    }
  }
  const draftParams = { id: app.id };
  const versionHref = (v: number, start = offset) =>
    studioUrl(ws, {
      ...draftParams,
      version: String(v),
      offset: String(start),
    });
  const sharedUrl = share ? studioUrl(ws, { share }) : null;
  return (
    <main className="mx-auto max-w-7xl space-y-5">
      <Link
        className={link}
        href={studioUrl(ws)}
        onClick={(e) => {
          if (dirty && !window.confirm('离开将放弃尚未保存的修改，继续吗？')) e.preventDefault();
        }}
      >
        返回应用工坊
      </Link>
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-sm text-muted-foreground">
            {historical ? '历史版本' : '创建者草稿'} · v{selected.version}
            {dirty ? ' · 尚未保存' : ''}
          </p>
          <h1 className="mt-1 break-words text-3xl font-semibold">{selected.title}</h1>
        </div>
        <div className="flex flex-wrap gap-2">
          <a
            className={button}
            href={studioApi(ws, { id: app.id, version: String(selected.version) }, true)}
            download
          >
            下载 v{selected.version} ZIP
          </a>
          {editable && (
            <button
              className={primary}
              disabled={locked || !dirty || !title.trim()}
              onClick={() => void change('save')}
            >
              保存新版本
            </button>
          )}
          {historical && canEdit && (
            <button className={primary} disabled={locked} onClick={() => void change('restore')}>
              恢复为新草稿版本
            </button>
          )}
        </div>
      </header>
      {notice && (
        <p className="rounded-md border px-3 py-2 text-sm" role="status">
          {notice}
        </p>
      )}
      <div className={panel + ' space-y-4'}>
        {editable && (
          <label className="grid max-w-md gap-1 text-sm">
            应用名称
            <input
              className={field}
              maxLength={100}
              value={title}
              disabled={locked}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
        )}
        <div className="grid gap-6 xl:grid-cols-2">
          <Files
            bundle={bundle}
            onChange={editable ? setBundle : undefined}
            disabled={locked}
            onReading={setReadingFiles}
          />
          <Preview bundle={bundle} />
        </div>
      </div>
      {app.projectId && (
        <div className="flex flex-wrap gap-4">
          <Link
            className={link}
            prefetch={false}
            href={
              '/' + encodeURIComponent(app.projectId) + '/chat?' + new URLSearchParams({ workspace_id: ws })
            }
            onClick={(e) => {
              if (dirty && !window.confirm('离开将放弃尚未保存的修改，继续吗？')) e.preventDefault();
            }}
          >
            原项目对话
          </Link>
          <Link
            className={link}
            onClick={(e) => {
              if (dirty && !window.confirm('离开将放弃尚未保存的修改，继续吗？')) e.preventDefault();
            }}
            href={studioHref(
              ws,
              app.projectId,
              selected.source.kind === 'result' ? { revision: selected.source.revision } : {},
            )}
          >
            查看关联项目与成果
          </Link>
        </div>
      )}
      {editable && <ProjectTools canCreateProject={canCreateProject} ws={ws} app={app} disabled={locked || dirty} />}
      <section className={panel + ' grid gap-3'}>
        <h2 className="font-semibold">草稿版本</h2>
        <div className="flex flex-wrap gap-2">
          {history.map((v) => (
            <Link
              key={v.version}
              className={v.version === selected.version ? primary : button}
              aria-current={v.version === selected.version ? 'page' : undefined}
              onClick={(e) => {
                if (dirty && !window.confirm('切换版本会放弃尚未保存的修改，继续吗？')) e.preventDefault();
              }}
              href={versionHref(v.version)}
            >
              v{v.version}
              {v.restoredFrom ? ' · 恢复自 v' + v.restoredFrom : ''}
              {v.version === published ? ' · 已共享' : ''}
            </Link>
          ))}
        </div>
        {(offset > 0 || more) && (
          <div className="flex gap-3">
            {offset > 0 && (
              <Link className={link} href={versionHref(selected.version, Math.max(0, offset - 20))}>
                较新版本
              </Link>
            )}
            {more && (
              <Link className={link} href={versionHref(selected.version, offset + 20)}>
                较早版本
              </Link>
            )}
          </div>
        )}
      </section>
      {!ws.startsWith('account:') && (
        <section className={panel + ' grid gap-3'}>
          <h2 className="font-semibold">空间共享</h2>
          <div className="flex flex-wrap items-center gap-3">
            {canDeliver && (
              <button
                className={button}
                disabled={locked || dirty || published === selected.version}
                onClick={() => void change('publish')}
              >
                共享固定版本 v{selected.version}
              </button>
            )}
            {sharedUrl && (
              <>
                <Link className={link} prefetch={false} href={sharedUrl}>
                  打开 v{published} 共享链接
                </Link>
                <button
                  className={button}
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(new URL(sharedUrl, window.location.origin).href);
                      setNotice('已复制共享链接。');
                    } catch {
                      setNotice('请使用“打开共享链接”复制地址。');
                    }
                  }}
                >
                  复制链接
                </button>
                {canDeliver && (
                  <button className={button} disabled={locked} onClick={() => void change('revoke')}>
                    撤回共享
                  </button>
                )}
              </>
            )}
            {!sharedUrl && <p className="text-sm text-muted-foreground">当前仅创建者可见。</p>}
          </div>
        </section>
      )}
      {assistant}
    </main>
  );
}
