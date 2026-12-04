'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { studioHref } from '@/lib/workbench/projects/contracts';

const input = 'w-full rounded-lg border border-input bg-background px-3 py-2 text-sm';
const msg = (e: unknown) => (e instanceof Error ? e.message : '操作未完成，请重试。');
async function post(url: string, data: unknown) {
  const response = await fetch(url, {
    method: 'POST',
    cache: 'no-store',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'x-shopgate-request': 'same-origin' },
    body: JSON.stringify(data),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || result?.success === false || !result) {
    throw new Error(typeof result?.message === 'string' ? result.message : '操作未完成，请检查权限和项目状态。');
  }
  return result;
}
export function ProjectForm({ workspace, project }: { workspace: string; project?: string }) {
  const router = useRouter(),
    request = useRef('');
  const [value, setValue] = useState(''),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState('');
  const params = new URLSearchParams({ workspace_id: workspace });
  return (
    <form
      className="grid max-w-2xl gap-3"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy || !value.trim()) return;
        setBusy(true);
        setNotice('');
        try {
          request.current ||= crypto.randomUUID();
          if (project) {
            await post('/api/chat/' + encodeURIComponent(project) + '/act?' + params, {
              instruction: value.trim(),
              requestId: request.current,
            });
            setNotice('请求已提交，可在项目对话与生成记录中查看进度。');
            setValue('');
            request.current = '';
            router.refresh();
          } else {
            const id = 'project-' + request.current;
            const created = await post('/api/projects?' + params, { projectId: id, name: value.trim() });
            if (created.data?.id !== id) throw new Error('项目标识未确认，请刷新项目列表。');
            router.push(studioHref(workspace, id, { tab: 'editor' }));
          }
        } catch (err) {
          setNotice(msg(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <label className="grid gap-2 text-sm font-medium">
        {project ? '生成或修改要求' : '新项目名称'}
        {project ? (
          <textarea
            className={input}
            rows={4}
            disabled={busy}
            required
            maxLength={8000}
            placeholder="描述希望在当前项目中完成的修改"
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              request.current = '';
            }}
          />
        ) : (
          <input
            className={input}
            disabled={busy}
            required
            maxLength={120}
            value={value}
            placeholder="例如，门店周报"
            onChange={(e) => {
              setValue(e.target.value);
              request.current = '';
            }}
          />
        )}
      </label>
      <Button className="justify-self-start" disabled={busy || !value.trim()}>
        {busy ? '正在提交…' : project ? '发送到项目生成队列' : '创建项目'}
      </Button>
      {notice && (
        <p role="status" className="text-sm">
          {notice}
        </p>
      )}
    </form>
  );
}
export function InspectResult({
  workspace,
  project,
  revision,
  files,
  previewAvailable,
}: {
  workspace: string;
  project: string;
  revision: string;
  files: { path: string; bytes: number; sha256: string }[];
  previewAvailable: boolean;
}) {
  const [body, setBody] = useState<{ path: string; text: string; preview?: boolean }>();
  const [notice, setNotice] = useState('');
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  async function load(index?: number) {
    abort.current?.abort();
    const c = new AbortController();
    abort.current = c;
    setBody(undefined);
    setNotice('正在核对版本…');
    const p = new URLSearchParams({ workspace_id: workspace, project_id: project, revision });
    if (index !== undefined) p.set('index', String(index));
    try {
      const r = await fetch(
        '/api/workbench/projects/' + (index === undefined ? 'preview' : 'artifact') + '?' + p,
        { signal: c.signal, cache: 'no-store' },
      );
      if (!r.ok) throw new Error((await r.json()).message || '当前成果不可用。');
      if (index === undefined) {
        if (r.headers.get('content-type')?.split(';')[0] !== 'text/plain')
          throw new Error('未收到已核验的静态预览。');
        const html = await r.text();
        if (!c.signal.aborted) setBody({ path: '验收页面静态预览', text: html, preview: true });
      } else {
        const file = await r.json();
        if (
          file.sha256 !== files[index].sha256 ||
          file.path !== files[index].path ||
          typeof file.content !== 'string'
        )
          throw new Error('成果版本不一致。');
        if (!c.signal.aborted) setBody({ path: file.path, text: file.content });
      }
      if (!c.signal.aborted) setNotice('');
    } catch (err) {
      if (!c.signal.aborted) setNotice(msg(err));
    }
  }
  return (
    <div className="space-y-4">
      {previewAvailable && (
        <Button variant="outline" onClick={() => void load()}>
          核验并打开沙箱预览
        </Button>
      )}
      <ul className="divide-y rounded-xl border bg-background">
        {files.map((f, i) => (
          <li key={f.path} className="flex flex-wrap items-center justify-between gap-3 p-3">
            <div className="min-w-0">
              <p className="break-all font-mono text-sm">{f.path}</p>
              <p className="mt-1 text-xs text-muted-foreground">
                {f.bytes.toLocaleString('zh-CN')} 字节 · {f.sha256.slice(0, 21)}…
              </p>
            </div>
            <Button variant="ghost" size="sm" onClick={() => void load(i)}>
              查看内容
            </Button>
          </li>
        ))}
      </ul>
      {!files.length && <p className="text-sm text-muted-foreground">此回执中没有可在工作室浏览的成果文件。</p>}
      {notice && (
        <p role="status" className="text-sm">
          {notice}
        </p>
      )}
      {body && (
        <section className="min-w-0 rounded-xl border p-3">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h4 className="break-all font-medium">{body.path}</h4>
            <Button variant="ghost" size="sm" onClick={() => setBody(undefined)}>
              关闭
            </Button>
          </div>
          {body.preview ? (
            <iframe
              title={body.path}
              sandbox=""
              referrerPolicy="no-referrer"
              srcDoc={body.text}
              className="h-[32rem] w-full rounded-lg border bg-white"
            />
          ) : (
            <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words bg-muted/40 p-3 text-xs">
              {body.text}
            </pre>
          )}
        </section>
      )}
    </div>
  );
}

export function HandoffControls({
  workspace,
  item,
  revokeId,
}: {
  workspace: string;
  item?: { id: string; version: number };
  revokeId?: string;
}) {
  const router = useRouter(),
    key = useRef(''),
    [recipient, setRecipient] = useState(''),
    [days, setDays] = useState(7);
  const [busy, setBusy] = useState(false),
    [notice, setNotice] = useState(''),
    [href, setHref] = useState('');
  const api =
    '/api/workbench/projects/handoffs?' + new URLSearchParams({ workspace_id: workspace, project_id: workspace });
  return (
    <form
      className="grid gap-2 text-sm"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        setNotice('');
        setHref('');
        try {
          key.current ||= crypto.randomUUID();
          const data = await post(
            api,
            revokeId
              ? { action: 'revoke', id: revokeId }
              : {
                  action: 'create',
                  id: key.current,
                  item_id: item!.id,
                  version: item!.version,
                  recipient: recipient.trim(),
                  days,
                },
          );
          if (revokeId) setNotice('已撤销交接。');
          else {
            setHref(studioHref(workspace, workspace, { handoff: data.id }));
            setNotice('交接已创建。');
          }
          router.refresh();
        } catch (err) {
          setNotice(msg(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      {!revokeId && (
        <div className="flex flex-wrap items-end gap-2">
          <label>
            接收成员账号 ID
            <input
              list="studio-recipients"
              className={input}
              required
              maxLength={120}
              value={recipient}
              onChange={(e) => {
                setRecipient(e.target.value);
                key.current = '';
              }}
            />
          </label>
          <label>
            有效期
            <select
              className={input}
              value={days}
              onChange={(e) => {
                setDays(Number(e.target.value));
                key.current = '';
              }}
            >
              {[1, 7, 30].map((n) => (
                <option key={n} value={n}>
                  {n} 天
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
      <Button
        variant="outline"
        size="sm"
        className="justify-self-start"
        disabled={busy || (!revokeId && !recipient.trim())}
      >
        {revokeId ? '撤销交接' : '创建只读交接'}
      </Button>
      {notice && <span role="status">{notice}</span>}
      {href && (
        <Link href={href} className="text-primary underline">
          打开交接链接
        </Link>
      )}
    </form>
  );
}
