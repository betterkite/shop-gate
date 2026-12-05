'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ProjectFiles } from './project-files';
import Link from 'next/link';
import { studioHref } from '@/lib/workbench/projects/contracts';
import {
  maxFiles,
  maxFileBytes,
  studioUrl,
  templateNames,
  validPath,
  type Source,
} from '@/lib/workbench/studio/contracts';
import { button, field, link, message, panel, primary, request, studioApi } from './client';

type Project = { id: string; name: string };
type Results = {
  revisions: { acceptedReceiptId: string | null; candidateVersion: number }[];
  canRead: boolean;
  more: boolean;
  result: { receiptId: string; version: number; files: { path: string; bytes: number }[] } | null;
};

export function ResultPicker({
  ws,
  project,
  initial,
  onChange,
}: {
  ws: string;
  project: string;
  initial?: string;
  onChange: (s: Source | null) => void;
}) {
  const [revision, setRevision] = useState(initial ?? '');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<Results | null>(null),
    [indices, setIndices] = useState<number[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ workspace_id: ws, project_id: project, page: String(page) });
    if (revision) params.set('revision', revision);
    request<Results>('/api/workbench/projects?' + params, undefined, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setData(result);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(message(e));
      });
    return () => controller.abort();
  }, [ws, project, revision, page]);
  function reset() {
    setData(null);
    setIndices([]);
    setError('');
    onChange(null);
  }
  return (
    <div className="grid gap-2">
      {error && <p role="alert">{error}</p>}
      {data?.result && (
        <label className="grid gap-1 text-sm">
          验收版本
          <select
            className={field}
            value={data.result.receiptId}
            onChange={(e) => {
              reset();
              setRevision(e.target.value);
            }}
          >
            {!data.revisions.some((r) => r.acceptedReceiptId === data.result?.receiptId) && (
              <option value={data.result.receiptId}>v{data.result.version}</option>
            )}
            {data.revisions.map(
              (r) =>
                r.acceptedReceiptId && (
                  <option key={r.acceptedReceiptId} value={r.acceptedReceiptId}>
                    v{r.candidateVersion} · {r.acceptedReceiptId.slice(-8)}
                  </option>
                ),
            )}
          </select>
        </label>
      )}
      {data?.result?.files.map(
        (f, i) =>
          validPath(f.path) && (
            <label className="flex items-center gap-2 break-all text-sm" key={f.path}>
              <input
                type="checkbox"
                checked={indices.includes(i)}
                disabled={f.bytes > maxFileBytes || (indices.length >= maxFiles && !indices.includes(i))}
                onChange={(e) => {
                  const next = e.target.checked ? [...indices, i] : indices.filter((n) => n !== i);
                  setIndices(next);
                  onChange(
                    next.length
                      ? {
                          kind: 'result',
                          project_id: project,
                          revision: data.result!.receiptId,
                          indices: next,
                        }
                      : null,
                  );
                }}
              />
              {f.path} · {Math.ceil(f.bytes / 1024)} KiB
            </label>
          ),
      )}
      {data && !data.result?.files.some((f) => validPath(f.path) && f.bytes <= maxFileBytes) && (
        <p className="text-sm text-muted-foreground">
          {data.canRead ? '此版本没有可导入的静态成果。' : '当前账号缺少读取项目成果的权限。'}
        </p>
      )}
      {!error && !data && <p role="status">正在读取验收记录…</p>}
      <div className="flex gap-2">
        {page > 1 && (
          <button
            className={button}
            type="button"
            onClick={() => {
              reset();
              setRevision('');
              setPage(page - 1);
            }}
          >
            上一页版本
          </button>
        )}
        {data?.more && (
          <button
            className={button}
            type="button"
            onClick={() => {
              reset();
              setRevision('');
              setPage(page + 1);
            }}
          >
            下一页版本
          </button>
        )}
      </div>
    </div>
  );
}
export function CreateApp({
  ws,
  projects,
  initialProject,
  revision,
  importResults,
}: {
  ws: string;
  projects: Project[];
  initialProject?: string;
  revision?: string;
  importResults?: boolean;
}) {
  const router = useRouter(),
    personal = ws.startsWith('account:');
  const [kind, setKind] = useState<Source['kind']>(revision || importResults ? 'result' : 'template');
  const creation = useRef({ signature: '', id: '' });
  const [preset, setPreset] = useState<keyof typeof templateNames>('blank');
  const [project, setProject] = useState(personal ? (initialProject ?? '') : ws);
  const [selected, setSelected] = useState<Source | null>(null),
    [paths, setPaths] = useState('');
  const [name, setName] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  return (
    <form
      className={panel + ' grid gap-4'}
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        setError('');
        setBusy(true);
        try {
          const source: Source | null =
            kind === 'result'
              ? selected
              : kind === 'project'
                ? {
                    kind,
                    project_id: project,
                    paths: paths
                      .split(/\r?\n/)
                      .map((p) => p.trim())
                      .filter(Boolean),
                  }
                : { kind, template: preset, ...(project && { project_id: project }) };
          if (!source || (source.kind === 'project' && !source.paths.length))
            throw new Error('请选择要导入的文件。');
          const signature = JSON.stringify([ws, name.trim(), source]);
          if (creation.current.signature !== signature)
            creation.current = { signature, id: crypto.randomUUID() };
          const { id } = creation.current;
          await request(studioApi(ws), { action: 'create', id, title: name, source });
          router.push(studioUrl(ws, { id }));
          router.refresh();
        } catch (err) {
          setError(message(err));
          setBusy(false);
        }
      }}
    >
      <h2 className="text-lg font-semibold">新建应用</h2>
      <fieldset disabled={busy} className="grid gap-3">
        <label className="grid gap-1 text-sm">
          应用名称
          <input
            className={field}
            value={name}
            maxLength={100}
            required
            onChange={(e) => setName(e.target.value)}
            placeholder="例如，门店活动页"
          />
        </label>
        <label className="grid gap-1 text-sm">
          起点
          <select
            className={field}
            value={kind}
            onChange={(e) => {
              setKind(e.target.value as Source['kind']);
              setSelected(null);
            }}
          >
            <option value="template">从模板开始</option>
            <option value="project">导入项目文件</option>
            <option value="result">导入已验收成果</option>
          </select>
        </label>
        {personal && (
          <label className="grid gap-1 text-sm">
            关联项目{kind === 'template' ? '（可选）' : ''}
            <input
              className={field}
              list="studio-projects"
              value={project}
              required={kind !== 'template'}
              placeholder="选择项目或输入项目编号"
              onChange={(e) => {
                setProject(e.target.value);
                setPaths('');
                setSelected(null);
              }}
            />
            <datalist id="studio-projects">
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </datalist>
          </label>
        )}
        {kind === 'template' && (
          <div role="group" aria-label="应用模板" className="flex flex-wrap gap-2">
            {(Object.keys(templateNames) as (keyof typeof templateNames)[]).map((t) => (
              <button
                type="button"
                key={t}
                className={t === preset ? primary : button}
                aria-pressed={t === preset}
                onClick={() => setPreset(t)}
              >
                {templateNames[t]}
              </button>
            ))}
          </div>
        )}
        {kind === 'project' && project && (
          <ProjectFiles key={project} ws={ws} project={project} paths={paths} onChange={setPaths} />
        )}
        {kind === 'project' && (
          <label className="grid gap-1 text-sm">
            项目内相对路径，每行一个
            <textarea
              className={field + ' font-mono'}
              rows={4}
              value={paths}
              required
              maxLength={4600}
              placeholder={'public/index.html\npublic/styles.css\ndata_file/final/report.csv'}
              onChange={(e) => setPaths(e.target.value)}
            />
            <span className="text-xs text-muted-foreground">
              支持 public/、data_file/final/、app/globals.css 和根目录常用静态入口。每份文件最多 96 KiB。
            </span>
          </label>
        )}
        {kind === 'result' && project && (
          <ResultPicker key={project} ws={ws} project={project} initial={revision} onChange={setSelected} />
        )}
        {project && (
          <div className="flex flex-wrap gap-4">
            <Link className={link} href={studioHref(ws, project)} prefetch={false}>
              查看项目与验收成果
            </Link>
            {personal && (
              <Link className={link} href={studioUrl(project)}>
                进入项目空间创建可共享应用
              </Link>
            )}
          </div>
        )}
        <button
          type="submit"
          className={primary + ' justify-self-start'}
          disabled={busy || !name.trim() || (kind === 'result' && !selected)}
        >
          {busy ? '正在创建…' : '创建并编辑'}
        </button>
      </fieldset>
      {error && (
        <p role="alert" className="text-sm">
          {error}
        </p>
      )}
    </form>
  );
}
