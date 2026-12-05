'use client';

import Link from 'next/link';
import { useAuth } from '@/contexts/AuthContext';
import { useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { detectPersonalMemoryCandidate } from '@/lib/platform/memory/candidate';
import {
  keys,
  labels,
  type MemoryRow,
  type MemoryView,
  type MemoryCommand,
  type MemoryKey,
} from '@/lib/workbench/chat/memory/contracts';
import { button, chatHref, field, muted, panel, primary } from '../view';

async function query<T>(url: string, command?: MemoryCommand, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, {
    cache: 'no-store',
    credentials: 'same-origin',
    signal,
    ...(command && {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shopgate-request': 'same-origin' },
      body: JSON.stringify(command),
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || '私人记忆暂时不可用。');
  return data;
}
const explanation = (e: unknown) => (e instanceof Error ? e.message : '操作未完成，请重试。');

function Preferences({ ws, chat }: { ws: string; chat: string }) {
  const endpoint = '/api/workbench/chat/memory?' + new URLSearchParams({ workspace_id: ws, chat_id: chat });
  const [open, setOpen] = useState(false),
    [view, setView] = useState<MemoryView | null>(null);
  const [refresh, setRefresh] = useState(0),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState('');
  const [editing, setEditing] = useState<MemoryRow | null>(null),
    [value, setValue] = useState('');
  const [key, setKey] = useState<MemoryKey>('output.answer_style'),
    [source, setSource] = useState('');
  const attempt = useRef({ signature: '', id: '' });
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    query<MemoryView>(endpoint, undefined, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setView(result);
      })
      .catch((e) => {
        if (!controller.signal.aborted) {
          setView(null);
          setNotice(explanation(e));
        }
      });
    return () => controller.abort();
  }, [open, endpoint, refresh]);
  function reset() {
    setEditing(null);
    setValue('');
    setSource('');
    setKey('output.answer_style');
    attempt.current = { signature: '', id: '' };
  }
  async function change(command: MemoryCommand) {
    if (busy) return;
    setBusy(true);
    setNotice('');
    try {
      await query(endpoint, command);
      if (command.action !== 'toggle') reset();
      setRefresh((n) => n + 1);
      setNotice(command.action === 'delete' ? '记忆已删除。' : '已保存。');
    } catch (e) {
      setNotice(explanation(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <details
      className={panel + ' mx-auto mt-5 max-w-7xl'}
      onToggle={(e) => {
        setOpen(e.currentTarget.open);
        if (!e.currentTarget.open) {
          setView(null);
          setNotice('');
          reset();
        }
      }}
    >
      <summary className="cursor-pointer font-semibold">私人记忆</summary>
      {open && (
        <div className="mt-4 grid gap-4">
          {!view && !notice && <p className={muted}>正在读取…</p>}
          {view && (
            <>
              <p className={muted}>仅当前账号在此工作空间与「{view.name}」的对话可使用这些记录。</p>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={view.chatEnabled}
                  disabled={busy || (!view.chatEnabled && (!view.accountEnabled || view.shared))}
                  onChange={(e) => void change({ action: 'toggle', enabled: e.target.checked })}
                />
                以后在此对话使用私人记忆
              </label>
              {!view.accountEnabled && (
                <Link className="text-sm text-primary underline" href="/account/memory">
                  去账号个人记忆启用个性化
                </Link>
              )}
              {view.shared && <p className={muted}>此对话正在共享，已暂停读取私人记忆。</p>}
              {view.rows.length > 0 ? (
                <ul className="divide-y">
                  {view.rows.map((row) => (
                    <li key={row.id} className="grid gap-1 py-3">
                      <p className="text-xs text-muted-foreground">
                        {labels[row.key]} · v{row.revision}
                      </p>
                      <p className="whitespace-pre-wrap break-words text-sm">{row.value}</p>
                      <div className="flex flex-wrap items-center gap-3">
                        <Link
                          className="text-xs text-primary underline"
                          href={chatHref(ws, {
                            chat_id: row.sourceChat,
                            ...(row.seq && { before: String(row.seq + 1) }),
                          })}
                        >
                          {row.seq ? '来源 · 第 ' + row.seq + ' 轮' : '来源 · 在此对话手动录入'}
                        </Link>
                        <button
                          className={button}
                          disabled={busy || !view.accountEnabled}
                          onClick={() => {
                            setEditing(row);
                            setKey(row.key);
                            setValue(row.value);
                            setNotice('');
                          }}
                        >
                          编辑
                        </button>
                        <button
                          className={button}
                          disabled={busy}
                          onClick={() => {
                            if (window.confirm('删除这条私人记忆？'))
                              void change({ action: 'delete', id: row.id, revision: row.revision });
                          }}
                        >
                          删除
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className={muted}>还没有为此智能体保存记忆。</p>
              )}
              <form
                className="grid max-w-2xl gap-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (editing)
                    void change({ action: 'edit', id: editing.id, revision: editing.revision, key, value });
                  else {
                    const signature = JSON.stringify([source, key, value]);
                    if (signature !== attempt.current.signature)
                      attempt.current = { signature, id: crypto.randomUUID() };
                    void change({
                      action: 'remember',
                      id: attempt.current.id,
                      key,
                      value,
                      turn: source || null,
                    });
                  }
                }}
              >
                <fieldset disabled={!view.accountEnabled || busy} className="grid gap-3">
                  <legend className="font-medium">{editing ? '编辑记忆' : '保存一条记忆'}</legend>
                  {!editing && (
                    <label className="text-sm">
                      来源
                      <select
                        className={field}
                        value={source}
                        onChange={(e) => {
                          const id = e.target.value;
                          setSource(id);
                          const question = view.sources.find((s) => s.id === id)?.question;
                          if (question) {
                            const candidate = detectPersonalMemoryCandidate(question);
                            setValue(candidate?.value ?? '');
                            if (candidate) setKey(candidate.key);
                          }
                        }}
                      >
                        <option value="">手动录入</option>
                        {view.sources.map((s) => (
                          <option key={s.id} value={s.id}>
                            第 {s.seq} 轮 · {s.question.slice(0, 40)}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  <label className="text-sm">
                    类型
                    <select
                      className={field}
                      value={key}
                      onChange={(e) => setKey(e.target.value as MemoryKey)}
                    >
                      {keys.map((k) => (
                        <option key={k} value={k}>
                          {labels[k]}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="text-sm">
                    记忆内容
                    <textarea
                      className={field}
                      rows={3}
                      maxLength={512}
                      required
                      value={value}
                      onChange={(e) => setValue(e.target.value)}
                    />
                  </label>
                  <div className="flex gap-2">
                    <button className={primary} disabled={!value.trim()}>
                      保存记忆
                    </button>
                    {editing && (
                      <button type="button" className={button} onClick={reset}>
                        取消编辑
                      </button>
                    )}
                  </div>
                </fieldset>
              </form>
            </>
          )}
          {notice && (
            <p className="text-sm" role="status">
              {notice}
            </p>
          )}
          <button
            className={button + ' justify-self-start'}
            disabled={busy}
            onClick={() => {
              setRefresh((n) => n + 1);
              setNotice('');
            }}
          >
            刷新记忆
          </button>
        </div>
      )}
    </details>
  );
}
export function ChatMemoryPanel() {
  const { user } = useAuth();
  const q = useSearchParams(),
    ws = q?.get('workspace_id'),
    chat = q?.get('chat_id');
  return ws && chat && user ? (
    <Preferences key={user.id + '/' + ws + '/' + chat} ws={ws} chat={chat} />
  ) : null;
}
