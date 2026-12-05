'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, useTransition } from 'react';
import { Bot, Download, Send } from 'lucide-react';
import { type ReleaseOption } from '@/lib/workbench/agents/contracts';
import { openTurn, statusLabels, type ChatPage } from '@/lib/workbench/chat/contracts';
import { toRef, type ChatAttachment } from '@/lib/workbench/chat/file-contracts';
import { AttachmentLinks, AttachmentPicker } from './attachments';
import { TurnEvents } from './events/turn-events';
import { Dictate, ReadAloud } from './voice';
import { ChatControls, updateChat } from './controls';
import { ConvertTurn } from './convert';
import { apiHref, button, chatHref, field, muted, panel, primary, request } from './view';

interface Props {
  workspaceId: string;
  actorId: string;
  page: ChatPage | null;
  canRun: boolean;
  before?: number;
  agents: ReleaseOption[];
  moreAgents: boolean;
}
const releaseKey = (r: ReleaseOption) => r.agentId + '/' + r.version;
export function ChatRoom({ workspaceId: ws, actorId, page, canRun, before, agents, moreAgents }: Props) {
  const router = useRouter();
  const [pending, navigate] = useTransition();
  const [options, setOptions] = useState(agents);
  const [more, setMore] = useState(moreAgents);
  const [release, setRelease] = useState(agents[0] ? releaseKey(agents[0]) : '');
  const [question, setQuestion] = useState('');
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [filesBusy, setFilesBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [converting, setConverting] = useState('');
  const sending = useRef(false);
  const attempt = useRef({ payload: '', id: '' });
  const chat = page?.chat;
  const latest = page?.turns.at(-1);
  const active = latest && openTurn(latest.status);
  const disabled = busy || pending || filesBusy;
  const scope = new URLSearchParams({ workspace_id: ws });
  useEffect(() => {
    if (!active && !page?.continuations?.length) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') router.refresh();
    }, 2500);
    return () => clearInterval(timer);
  }, [active, page?.continuations?.length, router]);
  async function act(fn: () => Promise<void>) {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作未完成，请重试。');
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }
  async function prepareAttempt(payload: string, kind: 'submit' | 'queue') {
    if (attempt.current.payload !== payload) attempt.current = { payload, id: crypto.randomUUID() };
    // Persist only a fingerprint and request ID across an ambiguous network acknowledgement.
    const storageKey = 'shopgate:chat-' + kind + ':' + ws + '/' + actorId + '/' + (chat?.id ?? 'new');
    try {
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
      const signature = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
      const previous = sessionStorage.getItem(storageKey)?.split('/');
      if (previous?.[0] === signature && previous[1]) attempt.current.id = previous[1];
      sessionStorage.setItem(storageKey, signature + '/' + attempt.current.id);
    } catch {
      /* The in-memory request ID also covers retries when storage is unavailable. */
    }
    return { requestId: attempt.current.id, storageKey };
  }
  function finishAttempt(storageKey: string) {
    try {
      sessionStorage.removeItem(storageKey);
    } catch {
      /* Storage is optional. */
    }
    setQuestion(''); setAttachments([]);
    attempt.current = { payload: '', id: '' };
  }
  async function ask() {
    const agent = options.find((a) => releaseKey(a) === release);
    if (!chat && !agent) return;
    const selection = attachments.length ? { attachments: attachments.map(toRef) } : {};
    const data = chat
      ? { action: 'ask', chat_id: chat.id, after_turn: chat.turnCount, question, ...selection }
      : { action: 'start', agent_id: agent!.agentId, version: agent!.version, question, ...selection };
    const payload = JSON.stringify(data);
    const { requestId, storageKey } = await prepareAttempt(payload, 'submit');
    const result = await request<{ chatId: string }>(ws, { ...data, request_id: requestId });
    finishAttempt(storageKey);
    navigate(() => {
      if (!chat) router.push(chatHref(ws, { chat_id: result.chatId }));
      router.refresh();
    });
  }
  async function queueQuestion() {
    if (!chat) return;
    const selection = attachments.length ? { attachments: attachments.map(toRef) } : {};
    const payload = JSON.stringify(['queue',chat.id,question,selection]);
    const { requestId, storageKey } = await prepareAttempt(payload, 'queue');
    await updateChat(ws,chat.id,{action:'queue',requestId,question,...selection});
    finishAttempt(storageKey);
    navigate(()=>router.refresh());
  }
  return (
    <div className="min-w-0 space-y-4">
      <section className={panel}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="break-words text-lg font-semibold">{chat?.title ?? '开始新对话'}</h2>
            {chat && (
              <p className={muted}>
                {chat.agentName} · v{chat.version} · {chat.turnCount} 轮
              </p>
            )}
          </div>
          {chat && (
            <a className={button} href={apiHref(ws, { view: 'export', chat_id: chat.id })} download>
              <Download size={15} />
              导出对话
            </a>
          )}
        </div>
        {!chat &&
          (options.length ? (
            <div className="mt-4">
              <label className="block text-sm">
                智能体发布版本
                <select
                  disabled={disabled}
                  className={field}
                  value={release}
                  onChange={(e) => setRelease(e.target.value)}
                >
                  {options.map((r) => (
                    <option key={releaseKey(r)} value={releaseKey(r)}>
                      {r.label}
                    </option>
                  ))}
                </select>
              </label>
              {more && (
                <button
                  className={button + ' mt-2'}
                  disabled={disabled}
                  onClick={() =>
                    act(async () => {
                      const next = await request<{ rows: ReleaseOption[]; hasMore: boolean }>(ws, undefined, {
                        view: 'agents',
                        offset: String(options.length),
                      });
                      setOptions((prev) => [...prev, ...next.rows]);
                      setMore(next.hasMore);
                    })
                  }
                >
                  更多智能体版本
                </button>
              )}
            </div>
          ) : (
            <div className="mt-5 rounded-lg bg-muted p-4">
              <Bot className="mb-2 text-primary" size={21} />
              <p>当前空间还没有已发布的智能体。</p>
              <Link
                className="mt-2 inline-block text-sm text-primary underline"
                href={'/workbench/agents?' + scope}
              >
                前往智能体工作室
              </Link>
            </div>
          ))}
        {chat && page && (
          <>
            <nav className="mt-3 flex flex-wrap gap-3 text-sm text-primary" aria-label="消息分页">
              {page.hasOlder && (
                <Link href={chatHref(ws, { chat_id: chat.id, before: String(page.turns[0].seq) })}>
                  较早消息
                </Link>
              )}
              {before && <Link href={chatHref(ws, { chat_id: chat.id })}>回到最新消息</Link>}
              {before && latest && latest.seq + 20 < chat.turnCount && (
                <Link href={chatHref(ws, { chat_id: chat.id, before: String(latest.seq + 21) })}>
                  较新消息
                </Link>
              )}
              <button disabled={disabled} onClick={() => navigate(() => router.refresh())}>
                刷新记录
              </button>
            </nav>
            {!page.turns.length && <p className={'mt-4 ' + muted}>这页没有消息。</p>}
            <ol className="mt-5 space-y-5">
              {page.turns.map((turn) => (
                <li key={turn.id} className="space-y-2 border-t pt-4">
                  <div className="ml-auto max-w-[92%] rounded-xl bg-accent px-4 py-3">
                    <p className="mb-1 text-xs font-semibold text-accent-foreground">
                      我 · 第 {turn.seq} 轮
                      <time className="ml-2 font-normal" dateTime={new Date(turn.createdAt).toISOString()}>
                        {new Date(turn.createdAt).toLocaleString('zh-CN', {
                          timeZone: 'Asia/Shanghai',
                          hour12: false,
                        })}
                      </time>
                    </p>
                    <p className="whitespace-pre-wrap break-words text-sm leading-6">{turn.question}</p>
                    <AttachmentLinks workspaceId={ws} items={turn.attachments} />
                  </div>
                  <div className="rounded-xl bg-muted/60 p-4">
                    <div className="flex flex-wrap items-center gap-2 text-sm font-semibold">
                      <Bot size={16} className="text-primary" />
                      {chat.agentName}
                      <span className="text-xs font-normal text-muted-foreground">
                        {statusLabels[turn.status]}
                      </span>
                    </div>
                    {turn.answer && (
                      <p className="mt-2 whitespace-pre-wrap break-words text-sm leading-6">{turn.answer}</p>
                    )}
                    <TurnEvents ws={ws} actorId={actorId} chatId={chat.id} turn={turn} canRun={canRun} />
                    {turn.error && <p className="mt-2 text-sm text-destructive">{turn.error}</p>}
                    <div className="mt-2 flex flex-wrap gap-3 text-xs">
                      {turn.answer && <ReadAloud text={turn.answer} />}
                      {canRun && openTurn(turn.status) && (
                        <button
                          className="text-destructive"
                          disabled={disabled}
                          onClick={() =>
                            act(async () => {
                              await request(ws, { action: 'cancel', chat_id: chat.id, turn_id: turn.id });
                              navigate(() => router.refresh());
                            })
                          }
                        >
                          取消本轮
                        </button>
                      )}
                      {canRun && (
                        <button
                          className="text-primary"
                          aria-expanded={converting === turn.id}
                          onClick={() => setConverting(converting === turn.id ? '' : turn.id)}
                        >
                          {converting === turn.id ? '收起工作流选项' : '转入工作流'}
                        </button>
                      )}
                    </div>
                    {converting === turn.id && <ConvertTurn ws={ws} chatId={chat.id} turn={turn} />}
                  </div>
                </li>
              ))}
            </ol>
          </>
        )}
      </section>
      {page && <ChatControls key={chat?.id} workspaceId={ws} page={page} canRun={canRun} />}
      {error && (
        <p role="alert" className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive">
          {error}
        </p>
      )}
      {!canRun ? (
        <p className={muted}>当前权限可查看和导出自己的对话。</p>
      ) : (
        !before &&
        (chat || options.length > 0) && (
          <form
            className={panel}
            onSubmit={(e) => {
              e.preventDefault();
              if (!disabled && question.trim()) void act(active || page?.continuations?.length ? queueQuestion : ask);
            }}
          >
            <label className="block text-sm font-semibold">
              {chat ? '继续提问' : '你的问题'}
              <textarea
                className={field}
                rows={3}
                maxLength={4000}
                value={question}
                disabled={disabled}
                placeholder={chat ? '围绕这段对话继续提问…' : '输入希望智能体处理的问题…'}
                onChange={(e) => setQuestion(e.target.value)}
              />
            </label>
            <AttachmentPicker workspaceId={ws} selected={attachments} onChange={setAttachments} onBusy={setFilesBusy} disabled={busy || pending} />
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground">
                追问使用最近最多 6 轮已完成的问答，上下文限 8,000 字符。
              </p>
              <Dictate disabled={disabled} append={text => setQuestion(previous => (previous + text).slice(0, 4000))} />
              <button className={primary} disabled={disabled || !question.trim()}>
                <Send size={15} />
                {active || page?.continuations?.length ? '加入提问队列' : '发送提问'}
              </button>
            </div>
          </form>
        )
      )}
    </div>
  );
}
