import { projectRoleForUser } from '@/lib/auth/authorization';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { WorkbenchProblem, recheckWorkbenchActor, type WorkbenchAccess } from '../access';
import { chatHandoffInboxRows } from '../chat/handoffs/store';
import { chatHandoffHref } from '../chat/handoffs/contracts';
import { pendingReviewRows } from '../flows/pending';

type Kind =
  | 'review'
  | 'handoff'
  | 'chat'
  | 'delivery'
  | 'channel'
  | 'clarify'
  | 'chat_handoff'
  | 'hook'
  | 'image';
interface Item {
  kind: Kind;
  id: string;
  detail: string;
  title: string;
  updated: Date;
}
export const actions: Record<Kind, string> = {
  clarify: '补充助手所需信息',
  chat_handoff: '接收对话交接',
  hook: '处理流程待办',
  image: '确认商品图方案',
  channel: '核对消息通道回执',
  review: '审核协作步骤',
  handoff: '查看交接文件',
  chat: '处理未完成的回答',
  delivery: '核对计划交付',
};

export function inboxLink(workspaceId: string, item: Item) {
  const query = new URLSearchParams({ workspace_id: workspaceId });
  switch (item.kind) {
    case 'review':
      query.set('run_id', item.id);
      return '/workbench/flows?' + query + '#flow-node-' + encodeURIComponent(item.detail);
    case 'handoff':
      query.set('project_id', workspaceId);
      query.set('tab', 'handoffs');
      query.set('handoff', item.id);
      return '/workbench/projects?' + query;
    case 'hook':
      query.set('view', 'todos');
      query.set('before', (BigInt(item.id) + 1n).toString());
      return '/workbench/hooks?' + query + '#hook-delivery-' + encodeURIComponent(item.id);
    case 'image':
      query.set('plan_id', item.id);
      return '/workbench/images?' + query;
    case 'chat_handoff':
      return chatHandoffHref(workspaceId, item.id);
    case 'clarify':
    case 'chat':
      query.set('chat_id', item.id);
      return '/workbench/chat?' + query;
    case 'channel':
      query.set('notice_id', item.id);
      return '/workbench/channels?' + query + '#channel-notice-' + encodeURIComponent(item.id);
    case 'delivery':
      query.set('plan_id', item.id);
      return '/workbench/automation?' + query;
  }
}

export async function readInbox(scope: Pick<WorkbenchAccess, 'workspaceId' | 'actorId'>, page: number) {
  const { workspaceId, actorId } = scope;
  await recheckWorkbenchActor(workspaceId, actorId, 'read');
  const managesChannels =
    workspaceId === 'account:' + actorId || (await projectRoleForUser(actorId, workspaceId)) === 'owner';
  const notices = managesChannels
    ? Prisma.sql`UNION ALL SELECT 'channel',m.id,'',c.app_id,m.created_at
    FROM workbench_inbound_messages m JOIN workbench_inbound_channels c ON c.id=m.channel_id
    WHERE c.workspace_id=${workspaceId} AND m.status IN ('failed','unknown') AND m.acknowledged_at IS NULL`
    : Prisma.empty;
  let reviews = Prisma.empty;
  try {
    await recheckWorkbenchActor(workspaceId, actorId, 'run');
    reviews = Prisma.sql`UNION ALL SELECT 'review',r.id,n.id,v.name || ' · ' || n.name,r.created_at
      ${pendingReviewRows(workspaceId, actorId)}`;
  } catch (error) {
    if (!(error instanceof WorkbenchProblem) || error.status !== 403) throw error;
  }
  const items = await prisma.$queryRaw<Item[]>`SELECT * FROM (
    SELECT 'chat'::text AS kind,c.id,''::text AS detail,c.title,t.finished_at AS updated
    FROM workbench_chats c JOIN workbench_chat_turns t
      ON (t.workspace_id,t.actor_id,t.chat_id,t.seq)=(c.workspace_id,c.actor_id,c.id,c.turn_count)
    WHERE c.workspace_id=${workspaceId} AND c.actor_id=${actorId} AND t.status='failed'
    UNION ALL SELECT 'clarify',c.id,t.id,c.title,e.created_at
    FROM workbench_chats c JOIN workbench_chat_turns t
      ON (t.workspace_id,t.actor_id,t.chat_id,t.seq)=(c.workspace_id,c.actor_id,c.id,c.turn_count)
    JOIN LATERAL (SELECT q.created_at FROM workbench_chat_events q WHERE q.turn_id=t.id AND q.kind='clarification'
      AND NOT EXISTS (SELECT 1 FROM workbench_chat_events a WHERE a.turn_id=t.id AND a.round=q.round AND a.kind='reply')
      ORDER BY q.id DESC LIMIT 1) e ON true
    WHERE c.workspace_id=${workspaceId} AND c.actor_id=${actorId} AND t.status='running'
      AND t.claim_id IS NULL AND t.available_at='infinity'::timestamptz
    UNION ALL ${chatHandoffInboxRows(workspaceId, actorId)}
    UNION ALL SELECT 'hook',d.id::text,'',v.name,d.updated_at FROM workbench_hook_deliveries d
      JOIN workbench_flow_hooks h ON h.id=d.hook_id JOIN workbench_flow_versions v USING(workspace_id,flow_id,version)
      WHERE h.workspace_id=${workspaceId} AND h.assignee_id=${actorId} AND d.state='todo'
    UNION ALL SELECT 'image',id,'',CASE purpose WHEN 'listing' THEN '商品主图' WHEN 'scene' THEN '商品场景图' ELSE '商品细节图' END,created_at
      FROM workbench_image_plans WHERE workspace_id=${workspaceId} AND actor_id=${actorId} AND state='quoted'
    UNION ALL SELECT 'handoff',h.id,'',v.title,h.created_at
    FROM workbench_project_snapshots h JOIN workbench_library_versions v
      ON (h.project_id,h.item_id,h.version)=(v.workspace_id,v.item_id,v.version)
    WHERE h.project_id=${workspaceId} AND h.recipient_id=${actorId}
      AND h.revoked_at IS NULL AND h.expires_at>CURRENT_TIMESTAMP
      AND h.body_sha256=encode(sha256(convert_to(v.body,'UTF8')),'hex')
    UNION ALL SELECT 'delivery',p.id,r.id,p.name,r.created_at
    FROM workbench_automation_plans p JOIN LATERAL (
      SELECT id,status,created_at FROM workbench_automation_runs
      WHERE workspace_id=p.workspace_id AND plan_id=p.id ORDER BY created_at DESC,id DESC LIMIT 1
    ) r ON true
    WHERE p.workspace_id=${workspaceId} AND p.actor_id=${actorId}
      AND r.status IN ('failed','interrupted','delivery_failed','delivery_unknown')
    ${reviews} ${notices}) items ORDER BY updated DESC,kind,id,detail LIMIT 21 OFFSET ${(page - 1) * 20}`;
  return { rows: items.slice(0, 20), more: items.length > 20 };
}
