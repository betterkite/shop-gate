'use client';

import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { type Draft, type Source } from '@/lib/workbench/studio/contracts';
import { ResultPicker } from './create';
import { field, message, panel, primary, request, studioApi } from './client';

export function ProjectTools({
  ws,
  app,
  disabled,
  canCreateProject,
}: {
  ws: string;
  app: Draft;
  disabled: boolean;
  canCreateProject?: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState('');
  const [source, setSource] = useState<Source | null>(null),
    [project, setProject] = useState('');
  const [options, setOptions] = useState<{ id: string; name: string }[]>([]);
  const creating = useRef(false);
  const [creationNotice, setCreationNotice] = useState('');
  return (
    <>
      {canCreateProject && !app.projectId && (
        <div className={panel}>
          <button
            type="button"
            className={primary}
            disabled={busy || disabled}
            onClick={async () => {
              if (creating.current || busy || disabled) return;
              creating.current = true;
              setBusy(true);
              setCreationNotice('');
              try {
                await request(studioApi(ws), {
                  action: 'create-project',
                  id: app.id,
                  requestId: crypto.randomUUID(),
                });
                setCreationNotice('已关联执行项目。构建入口按当前项目运行权限显示。');
                router.refresh();
              } catch (error) {
                setCreationNotice(message(error));
              } finally {
                creating.current = false;
                setBusy(false);
              }
            }}
          >
            创建并关联我的执行项目
          </button>
          {creationNotice && (
            <p role="status" className="mt-2 text-sm">
              {creationNotice}
            </p>
          )}
        </div>
      )}
      <details
        className={panel}
        onToggle={(e) => {
          const visible = e.currentTarget.open;
          setOpen(visible);
          if (visible && !app.projectId && !options.length)
            void request<{ rows: typeof options }>(
              '/api/workbench/projects?' + new URLSearchParams({ workspace_id: ws }),
            )
              .then((r) => setOptions(r.rows))
              .catch((err) => setNotice(message(err)));
        }}
      >
        <summary className="cursor-pointer font-semibold">
          {app.projectId ? '把项目验收成果导回此应用' : '关联已有项目'}
        </summary>
        {open && (
          <form
            className="mt-3 grid gap-3"
            onSubmit={async (e) => {
              e.preventDefault();
              if (busy || disabled) return;
              setBusy(true);
              setNotice('');
              try {
                if (app.projectId) {
                  if (!source) throw new Error('请选择一个验收版本及其成果文件。');
                  await request(studioApi(ws), { action: 'import', id: app.id, base: app.head, source });
                  setNotice('已导入为新版本。');
                } else {
                  await request(studioApi(ws), { action: 'link', id: app.id, project_id: project });
                  setNotice('已关联项目。');
                }
                router.refresh();
              } catch (err) {
                setNotice(message(err));
              } finally {
                setBusy(false);
              }
            }}
          >
            <fieldset disabled={disabled || busy} className="grid gap-3">
              {app.projectId ? (
                <>
                  <p className="text-sm text-muted-foreground">
                    选中的成果将组成新的草稿版本。可以在历史版本中恢复之前的文件。
                  </p>
                  <ResultPicker ws={ws} project={app.projectId} onChange={setSource} />
                </>
              ) : (
                <label className="grid gap-1 text-sm">
                  项目编号
                  <input
                    className={field}
                    list="studio-bind-projects"
                    value={project}
                    required
                    onChange={(e) => setProject(e.target.value)}
                  />
                  <datalist id="studio-bind-projects">
                    {options.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </datalist>
                </label>
              )}
              <button
                className={primary + ' justify-self-start'}
                disabled={disabled || busy || (app.projectId ? !source : !project)}
              >
                {app.projectId ? '导入为新版本' : '关联项目以继续构建'}
              </button>
            </fieldset>
            {disabled && <p className="text-sm">请先保存当前修改。</p>}
            {notice && (
              <p className="text-sm" role="status">
                {notice}
              </p>
            )}
          </form>
        )}
      </details>
    </>
  );
}
