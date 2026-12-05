'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { ChatPage } from '@/lib/workbench/chat/contracts';
import { ChatHandoffEntry } from './handoffs/entry';
import { AttachmentLinks } from './attachments';
import { button, field, muted, panel } from './view';

export async function updateChat(workspaceId: string, chatId: string, command: object) {
  const url =
    '/api/workbench/chat/controls?' + new URLSearchParams({ workspace_id: workspaceId, chat_id: chatId });
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-shopgate-request': 'same-origin' },
    body: JSON.stringify(command),
    credentials: 'same-origin',
    cache: 'no-store',
  });
  const body = await res.json();
  if (!res.ok) throw new Error(body.message ?? '操作未完成，请重试。');
  return body;
}
export function ChatControls({
  workspaceId,
  page,
  canRun,
}: {
  workspaceId: string;
  page: ChatPage;
  canRun: boolean;
}) {
  const router = useRouter(),
    chat = page.chat;
  const [goal, setGoal] = useState(chat.goal ?? '');
  const [criteria, setCriteria] = useState(chat.acceptance ?? '');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  async function save(command: object, success: string) {
    setBusy(true);
    setMessage('');
    try {
      await updateChat(workspaceId, chat.id, command);
      router.refresh();
      setMessage(success);
    } catch (e) {
      setMessage(e instanceof Error ? e.message : '保存失败。');
    } finally {
      setBusy(false);
    }
  }
  const link =
    '/workbench/shared-chat?' + new URLSearchParams({ workspace_id: workspaceId, id: chat.sharedId ?? '' });
  return (
    <details className={panel}>
      <summary className="cursor-pointer font-medium">任务目标、排队与共享</summary>
      <div className="mt-4 space-y-3">
        <label className="block text-sm">
          任务目标
          <input
            className={field}
            value={goal}
            maxLength={600}
            disabled={!canRun || busy}
            onChange={(e) => setGoal(e.target.value)}
          />
        </label>
        <label className="block text-sm">
          验收条件
          <textarea
            className={field}
            value={criteria}
            maxLength={600}
            disabled={!canRun || busy}
            onChange={(e) => setCriteria(e.target.value)}
          />
        </label>
        {canRun && (
          <button
            className={button}
            disabled={busy}
            onClick={() =>
              save(
                { action: 'intent', goal, acceptance: criteria, revision: chat.intentRevision ?? 0 },
                '已保存，下一轮将使用这些要求。',
              )
            }
          >
            保存目标与条件
          </button>
        )}
        {Boolean(page.continuations?.length) && (
          <div>
            <h3 className="text-sm font-semibold">排队中的提问</h3>
            <ol className="list-decimal space-y-2 pl-5">
              {page.continuations?.map((e) => (
                <li key={e.id} className="break-words text-sm">
                  {e.question}{' '}
                  <button
                    className="text-primary"
                    disabled={busy}
                    onClick={() => save({ action: 'withdraw', id: e.id }, '已撤回提问。')}
                  >
                    撤回
                  </button>
                  <AttachmentLinks workspaceId={workspaceId} items={e.attachments} />
                </li>
              ))}
            </ol>
          </div>
        )}
        {!workspaceId.startsWith('account:') && (
          <div className="space-y-2 border-t pt-3">
            <p className={muted}>开启后，持有链接的当前空间成员可阅读这段对话已完成的问答，包括后续回复。</p>
            {chat.sharedId && (
              <Link href={link} className="mr-3 text-sm text-primary underline">
                打开只读链接
              </Link>
            )}
            <button
              className={button}
              disabled={busy}
              onClick={() =>
                save(
                  { action: 'share', enable: !chat.sharedId },
                  chat.sharedId ? '共享已关闭。' : '只读链接已开启。',
                )
              }
            >
              {chat.sharedId ? '关闭共享' : '开启空间共享'}
            </button>
          </div>
        )}
        <ChatHandoffEntry workspaceId={workspaceId} chatId={chat.id} />
        {message && (
          <p role="status" className={muted}>
            {message}
          </p>
        )}
      </div>
    </details>
  );
}
