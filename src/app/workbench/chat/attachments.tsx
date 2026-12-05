'use client';

import { useRef, useState } from 'react';
import { maxReferenceBytes } from '@/lib/workbench/images/contracts';
import {
  asChatImage,
  chatFileHref,
  documentType,
  maxChatFileBytes,
  maxChatFiles,
  type ChatAttachment,
} from '@/lib/workbench/chat/file-contracts';
import { button, muted } from './view';

export function AttachmentLinks({ workspaceId, items }: { workspaceId: string; items?: ChatAttachment[] }) {
  if (!items?.length) return null;
  return (
    <ul className="mt-2 space-y-1 text-xs">
      {items.map((item) => (
        <li key={item.kind + item.id} className="flex flex-wrap items-center gap-x-2">
          <span className="break-all">{item.name}</span>
          <span>
            {item.width ? item.width + ' × ' + item.height : Math.ceil(item.sizeBytes / 1024) + ' KiB'}
          </span>
          {item.kind === 'reference' && <span>{item.readPixels ? '本轮已授权缩略图' : '仅参考信息'}</span>}
          <a
            href={chatFileHref(workspaceId, item)}
            target="_blank"
            rel="noopener noreferrer"
            className="text-primary underline"
          >
            预览
          </a>
          <a href={chatFileHref(workspaceId, item, true)} download className="text-primary underline">
            下载
          </a>
        </li>
      ))}
    </ul>
  );
}

interface Props {
  workspaceId: string;
  selected: ChatAttachment[];
  onChange: (items: ChatAttachment[]) => void;
  onBusy: (state: boolean) => void;
  disabled: boolean;
}
export function AttachmentPicker({ workspaceId, selected, onChange, onBusy, disabled }: Props) {
  const [choices, setChoices] = useState<ChatAttachment[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const lock = useRef(false);
  const field = useRef<HTMLInputElement>(null);
  const query = '?' + new URLSearchParams({ workspace_id: workspaceId });
  const endpoint = '/api/workbench/chat/files' + query;

  async function action(fn: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setWorking(true);
    onBusy(true);
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : '附件操作未完成。');
    } finally {
      lock.current = false;
      setWorking(false);
      onBusy(false);
    }
  }
  async function refresh() {
    const res = await fetch(endpoint, { credentials: 'same-origin', cache: 'no-store' });
    const body = await res.json();
    if (!res.ok) throw new Error(body.message ?? '无法读取附件。');
    setChoices(body.files);
    setLoaded(true);
  }
  async function upload(files: File[]) {
    if (selected.length + files.length > maxChatFiles) throw new Error('每条提问最多使用四个附件。');
    const next = [...selected];
    try {
      for (const file of files) {
        const image = ['image/png', 'image/jpeg', 'image/avif'].includes(file.type);
        if (!image && !documentType(file.name)) throw new Error('请选择 TXT、CSV、TSV、MD、JSON、XLSX、文字 PDF 或静态参考图。');
        if (file.size > (image ? maxReferenceBytes : maxChatFileBytes))
          throw new Error(image ? '参考图最大 16 MiB。' : '文档附件最大 1 MiB。');
        const res = await fetch(image ? '/api/workbench/images/references' + query : endpoint, {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'x-shopgate-request': 'same-origin',
            'Content-Type': file.type || 'application/octet-stream',
            ...(!image && { 'X-Chat-Filename': encodeURIComponent(file.name) }),
          },
          body: file,
        });
        const body = await res.json();
        if (!res.ok) throw new Error(body.message ?? '上传失败。');
        const item: ChatAttachment = image ? asChatImage(body) : body;
        if (!next.some((i) => i.kind === item.kind && i.id === item.id)) next.push(item);
        onChange([...next]);
        setChoices((list) => [item, ...list.filter((i) => i.kind !== item.kind || i.id !== item.id)]);
      }
    } finally {
      if (field.current) field.current.value = '';
    }
  }
  function toggle(item: ChatAttachment) {
    const exists = selected.some((i) => i.id === item.id && i.kind === item.kind);
    onChange(exists ? selected.filter((i) => i.id !== item.id || i.kind !== item.kind) : [...selected, item]);
  }
  async function remove(item: ChatAttachment) {
    if (!window.confirm('删除个人文件「' + item.name + '」？')) return;
    const res = await fetch(chatFileHref(workspaceId, item), {
      method: 'DELETE',
      headers: { 'x-shopgate-request': 'same-origin' },
      credentials: 'same-origin',
    });
    if (!res.ok) throw new Error((await res.json()).message ?? '删除失败。');
    await refresh();
  }

  return (
    <details
      className="mt-3 rounded-lg border p-3"
      onToggle={(e) => {
        if (e.currentTarget.open && !loaded && !disabled) void action(refresh);
      }}
    >
      <summary className="cursor-pointer text-sm font-medium">
        提问附件{selected.length > 0 && ' · 已选 ' + selected.length}
      </summary>
      <fieldset disabled={disabled || working} className="mt-3 space-y-3">
        <p className={muted}>每轮最多 4 个附件。文档每个最多 1 MiB，首段最多 2400 字符，多文件会缩短。助手可继续在本轮文档中按词、工作表、行或页定位，每次最多 4 段，每段最多 320 字符。XLSX 读取可见工作表和已保存的单元格值。扫描 PDF 需先做 OCR。参考图每张最多 16 MiB。逐图授权后，已启用识图的模型可收到最长边 512 像素的缩略图。文本模型或金额限额运行仅收到参考编号和尺寸。</p>
        <label className="block text-sm">
          上传文档或参考图
          <input
            type="file"
            ref={field}
            className="mt-1 block w-full text-sm"
            multiple
            accept=".txt,.csv,.tsv,.md,.json,.xlsx,.pdf,image/jpeg,image/png,image/avif"
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              if (files.length) void action(() => upload(files));
            }}
          />
        </label>
        {choices.length > 0 && (
          <ul aria-label="我的文件和参考图" className="max-h-56 space-y-1 overflow-auto">
            {choices.map((item) => {
              const checked = selected.some((i) => i.id === item.id && i.kind === item.kind);
              return (
                <li key={item.kind + item.id} className="flex flex-wrap items-center gap-x-3 text-sm">
                  <label className="flex min-w-0 items-center gap-2 py-1">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!checked && selected.length >= maxChatFiles}
                      onChange={() => toggle(item)}
                    />
                    <span className="break-all">{item.name}</span>
                  </label>
                  <a
                    href={chatFileHref(workspaceId, item)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs text-primary underline"
                  >
                    预览
                  </a>
                  {checked && item.kind === 'reference' && (
                    <label className="flex items-center gap-2 text-xs">
                      <input type="checkbox"
                        checked={selected.some(entry => entry.id === item.id && entry.readPixels)}
                        onChange={e => onChange(selected.map(entry => {
                          if (entry.kind !== 'reference' || entry.id !== item.id) return entry;
                          const { readPixels: _previous, ...reference } = entry;
                          return e.target.checked ? { ...reference, readPixels:true } : reference;
                        }))}
                      />
                      允许本轮执行模型读取这张图的缩略图（含重试与澄清）
                    </label>
                  )}
                  {!checked && item.kind === 'file' && (
                    <button
                      type="button"
                      className="text-xs text-muted-foreground"
                      onClick={() => void action(() => remove(item))}
                    >
                      删除未使用文件
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        <button type="button" className={button} onClick={() => void action(refresh)}>
          刷新附件
        </button>
      </fieldset>
      {working && (
        <p role="status" className={muted}>
          正在处理附件…
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </details>
  );
}
