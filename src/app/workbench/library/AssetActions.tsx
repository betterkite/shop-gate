'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Check, ClipboardCopy, FilePlus2, FileUp, PencilLine, Send, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { maxChatFileBytes } from '@/lib/workbench/chat/file-contracts';
import { MAX_BYTES, referencePath, type LibraryDetail } from '@/lib/workbench/library/types';

type Props = { workspaceId: string; item?: LibraryDetail };
export function AssetActions({ workspaceId, item }: Props) {
  const router = useRouter();
  const fileInput = useRef<HTMLInputElement>(null);
  const pending = useRef(false);
  const [form, setForm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [imports, setImports] = useState<{ name: string; href?: string; error?: string }[]>([]);
  const activeImport = useRef<AbortController | null>(null);
  useEffect(() => () => activeImport.current?.abort(), []);
  async function importFiles(files: File[]) {
    if (!files.length || pending.current) return;
    if (files.length > 8) { setError('一次最多选择 8 份资料。'); return; }
    const controller = new AbortController();
    activeImport.current = controller;
    pending.current = true;
    setBusy(true); setError(''); setImports([]);
    try {
      for (const file of files) {
        try {
          const binary = /\.(pdf|xlsx)$/i.test(file.name);
          if (file.size > (binary ? maxChatFileBytes : MAX_BYTES)) throw new Error(binary ? '原件超过 1 MiB。' : '文本超过 256 KiB。');
          const query = new URLSearchParams({ workspace_id: workspaceId, filename: file.name });
          const response = await fetch('/api/workbench/library/import?' + query, {
            method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' },
            cache: 'no-store', signal: controller.signal,
          });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || result.message || '导入失败。');
          if (controller.signal.aborted) return;
          const href = referencePath(workspaceId, result.id, result.version) + '&drafts=1';
          setImports(rows => [...rows, { name: file.name, href }]);
          if (files.length === 1) router.push(href, { scroll: false });
        } catch (e) {
          if (controller.signal.aborted) return;
          setImports(rows => [...rows, { name: file.name, error: e instanceof Error ? e.message : '导入失败。' }]);
        }
      }
      router.refresh();
    } finally {
      activeImport.current = null;
      pending.current = false;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  async function submit(
    path: string,
    body: BodyInit,
  ) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const params = new URLSearchParams({ workspace_id: workspaceId });
      const response = await fetch('/api/workbench/library' + path + '?' + params, {
        method: 'POST',
        body,
        headers: { 'Content-Type': 'application/json' },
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
              导入 UTF-8 文档、表格和 PDF
            </Button>
            <input
              ref={fileInput}
              type="file"
              className="hidden"
              multiple
              aria-label="选择本地文档、工作簿或文字 PDF"
              onChange={(event) => {
                const files = Array.from(event.currentTarget.files ?? []);
                event.currentTarget.value = '';
                void importFiles(files);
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
      {!item && <p className="text-xs text-muted-foreground">一次最多 8 份。CSV 和其他 UTF-8 文本每份最多 256 KiB。XLSX、文字 PDF 原件每份最多 1 MiB。资料库保存可审核的提取文本（含位置，最多 256 KiB）。XLSX 读取可见工作表和已保存的单元格值。扫描 PDF 需先做 OCR。</p>}
      {imports.length > 0 && <ul aria-label="逐文件导入结果" className="text-sm">
        {imports.map((r, index) => <li key={index}>{r.href ? <a className="text-primary underline" href={r.href}>{r.name} · 查看草稿</a> : <span role="alert">{r.name} · {r.error}</span>}</li>)}
      </ul>}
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
