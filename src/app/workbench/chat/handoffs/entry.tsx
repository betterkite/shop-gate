import Link from 'next/link';

export function ChatHandoffEntry({ workspaceId, chatId }: { workspaceId: string; chatId: string }) {
  if (workspaceId.startsWith('account:')) return null;
  return (
    <Link
      className="inline-block text-sm text-primary underline"
      href={'/workbench/chat/handoffs?' + new URLSearchParams({ workspace_id: workspaceId, chat_id: chatId })}
    >
      交接此对话任务
    </Link>
  );
}
