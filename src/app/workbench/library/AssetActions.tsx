'use client';

import { useRouter } from 'next/navigation';
import { useRef, useState, type FormEvent } from 'react';
import { Check, ClipboardCopy, FilePlus2, FileUp, PencilLine, Send, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { MAX_BYTES, referencePath, type LibraryDetail } from '@/lib/workbench/library/types';

type Props = { workspaceId: string; item?: LibraryDetail };
export function AssetActions({ workspaceId, item }: Props) {
  const router = useRouter();
  const fileInput = useRef<HTMLInputElement>(null);
  const pending = useRef(false);
  const [form, setForm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(
    path: string,
    body: BodyInit,
    mime = 'application/json',
    extra?: Record<string, string>,
  ) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const params = new URLSearchParams({ workspace_id: workspaceId, ...extra });
      const response = await fetch('/api/workbench/library' + path + '?' + params, {
        method: 'POST',
        body,
        headers: { 'Content-Type': mime },
        cache: 'no-store',
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || '保存失败，请重试。');
      setForm(false);
      router.push(referencePath(workspaceId, result.id, result.version) + '&drafts=1', { scroll: false });
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : '请求失败，请重试。');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void submit(
      item ? '/' + encodeURIComponent(item.id) : '',
      JSON.stringify({
        title: fields.get('title'),
        text: fields.get('text'),
        ...(item && { action: 'revise', version: item.version }),
      }),
    );
  }
  function decide(action: 'review' | 'publish') {
    if (item)
      void submit('/' + encodeURIComponent(item.id), JSON.stringify({ action, version: item.version }));
  }
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        {!item?.id.startsWith('shared-skill-') && (
          <Button
            size="sm"
            disabled={busy}
            variant={item ? 'outline' : 'default'}
            onClick={() => {
              setForm(!form);
              setError('');
            }}
          >
            {form ? <X /> : item ? <PencilLine /> : <FilePlus2 />}
            {form ? '收起编辑' : item ? '修订资料' : '新建笔记'}
          </Button>
        )}
        {!item && (
          <>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => fileInput.current?.click()}>
              <FileUp />
              导入 UTF-8 文档
            </Button>
            <input
              ref={fileInput}
              type="file"
              className="hidden"
              aria-label="选择本地 UTF-8 文档"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = '';
                if (!file) return;
                if (file.size > MAX_BYTES) {
                  setError('文件超过 256 KiB。');
                  return;
                }
                void submit('/import', file, 'application/octet-stream', { filename: file.name });
              }}
            />
          </>
        )}
        {item?.status === 'draft' && (
          <Button size="sm" disabled={busy} onClick={() => decide('review')}>
            <Check />
            确认已审核
          </Button>
        )}
        {item?.status === 'reviewed' && (
          <Button size="sm" disabled={busy} onClick={() => decide('publish')}>
            <Send />
            发布此版本
          </Button>
        )}
      </div>
      {form && (
        <form onSubmit={save} className="space-y-3 rounded-lg border bg-background p-4">
          <label className="block space-y-1 text-sm">
            <span>标题</span>
            <Input name="title" required maxLength={150} defaultValue={item?.title} />
          </label>
          <label className="block space-y-1 text-sm">
            <span>正文</span>
            <Textarea name="text" required rows={9} defaultValue={item?.text} />
          </label>
          <Button type="submit" size="sm" disabled={busy}>
            {busy ? '正在保存…' : item ? '保存为新版本' : '保存草稿'}
          </Button>
        </form>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
export function CopyReference({ path }: { path: string }) {
  const [status, setStatus] = useState<'idle' | 'copied' | 'manual'>('idle');
  const [fullLink, setFullLink] = useState(path);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        size="sm"
        variant="outline"
        onClick={async () => {
          const link = new URL(path, window.location.origin).href;
          setFullLink(link);
          try {
            await navigator.clipboard.writeText(link);
            setStatus('copied');
          } catch {
            setStatus('manual');
          }
        }}
      >
        <ClipboardCopy />
        {status === 'copied' ? '已复制 Agent / 工作流引用' : '复制 Agent / 工作流引用'}
      </Button>
      {status === 'manual' && (
        <Input
          aria-label="复制到 Agent 或工作流的版本引用"
          readOnly
          value={fullLink}
          onFocus={(e) => e.target.select()}
        />
      )}
    </div>
  );
}
