import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { recheckWorkbenchActor, WorkbenchProblem } from '@/lib/workbench/access';
import { allowed } from '@/lib/workbench/projects/access';
import { limits } from '@/lib/workbench/agents/contracts';
import { conversationContext } from '../context';
import type { Scope } from '../contracts';
import {
  pinHref,
  type Brief,
  type Choices,
  type Evidence,
  type Handoff,
  type Pinned,
  type Send,
} from './contracts';
import { memberRole, missing, pinChoices, resolvePins } from './pins';

type Tx = Prisma.TransactionClient;
type Row = {
  id: string;
  sender_id: string;
  recipient_id: string;
  request_hash: string;
  agent_id: string;
  agent_version: number;
  state: 'pending' | 'accepted' | 'revoked';
  destination_chat_id: string | null;
  expires_at: Date;
  expired: boolean;
  sender: string;
  recipient: string;
  goal: string;
  next_step: string;
  acceptance: string;
  evidence: Evidence[];
  pins: Pinned[];
};
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const names = Prisma.sql`JOIN auth_users sender ON sender.id=h.sender_id JOIN auth_users recipient ON recipient.id=h.recipient_id`;
const columns = Prisma.sql`h.*, sender.name AS sender, recipient.name AS recipient, h.expires_at <= clock_timestamp() AS expired`;
function visible(s: Scope) {
  return Prisma.sql`h.workspace_id=${s.workspaceId} AND (h.sender_id=${s.actorId} OR h.recipient_id=${s.actorId})`;
}
function view(s: Scope, r: Row): Handoff {
  return {
    id: r.id,
    direction: r.sender_id === s.actorId ? 'sent' : 'received',
    status: r.state === 'pending' && r.expired ? 'expired' : r.state,
    expiresAt: r.expires_at.toISOString(),
    sender: r.sender,
    recipient: r.recipient,
    destinationChatId: r.recipient_id === s.actorId ? r.destination_chat_id : null,
  };
}
async function row(db: Tx, s: Scope, id: string, lock = false) {
  const [r] = await db.$queryRaw<Row[]>`SELECT ${columns} FROM workbench_chat_handoffs h ${names}
    WHERE ${visible(s)} AND h.id=${id} ${lock ? Prisma.sql`FOR UPDATE OF h` : Prisma.empty}`;
  if (!r) throw missing();
  return r;
}
async function participants(s: Scope, senderId: string, recipientId: string) {
  if (senderId === recipientId) throw new WorkbenchProblem(422, '请选择其他成员。');
  const accounts = await prisma.authUser.findMany({
    where: { id: { in: [senderId, recipientId] } },
    select: { id: true, accessVersion: true },
  });
  const [senderRole, recipientRole] = await Promise.all([
    memberRole({ ...s, actorId: senderId }),
    memberRole({ ...s, actorId: recipientId }),
    recheckWorkbenchActor(s.workspaceId, senderId, 'deliver'),
    recheckWorkbenchActor(s.workspaceId, recipientId, 'run'),
  ]);
  return new Map(
    accounts.map(
      (a) =>
        [a.id, { role: a.id === senderId ? senderRole : recipientRole, version: a.accessVersion }] as const,
    ),
  );
}

// Keep account and membership changes ordered with publication or acceptance of the handoff.
async function lockParticipants(
  tx: Tx,
  workspaceId: string,
  roles: Awaited<ReturnType<typeof participants>>,
) {
  const ids = Prisma.join([...roles.keys()]);
  const [project] = await tx.$queryRaw<
    { owner_id: string | null }[]
  >`SELECT owner_id FROM projects WHERE id=${workspaceId} FOR SHARE`;
  const users = await tx.$queryRaw<
    { id: string; access_version: number }[]
  >`SELECT id,access_version FROM auth_users WHERE id IN (${ids}) AND NOT must_change_password
    AND (NOT banned OR ban_expires <= clock_timestamp()) ORDER BY id FOR SHARE`;
  const members = await tx.$queryRaw<
    { user_id: string; role: string }[]
  >`SELECT user_id,role FROM project_memberships
    WHERE project_id=${workspaceId} AND user_id IN (${ids}) ORDER BY user_id FOR SHARE`;
  if (
    !project ||
    roles.size !== 2 ||
    users.length !== 2 ||
    users.some(
      (u) =>
        roles.get(u.id)?.version !== u.access_version ||
        roles.get(u.id)?.role !==
          (project.owner_id === u.id ? 'owner' : members.find((m) => m.user_id === u.id)?.role),
    )
  )
    throw missing();
}
function excerpt(text: string, chatId: string) {
  return text
    .replaceAll(chatId, '［原对话编号已省略］')
    .replace(/(?:https?:\/\/|\/(?:api\/)?workbench\/)[^\s<>，。；）】]+/giu, '［链接已省略］');
}
async function source(db: Tx, s: Scope, chatId: string, lock = false) {
  const [chat] = await db.$queryRaw<
    { agent_id: string; version: number; goal: string; acceptance: string }[]
  >`SELECT agent_id,version,goal,acceptance FROM workbench_chats
    WHERE workspace_id=${s.workspaceId} AND actor_id=${s.actorId} AND id=${chatId} ${lock ? Prisma.sql`FOR SHARE` : Prisma.empty}`;
  if (!chat) throw missing();
  const turns = await db.$queryRaw<
    Evidence[]
  >`SELECT seq,left(question,140) AS question,left(answer,220) AS answer FROM workbench_chat_turns
    WHERE workspace_id=${s.workspaceId} AND actor_id=${s.actorId} AND chat_id=${chatId} AND status='completed'
    ORDER BY seq DESC LIMIT 2`;
  const evidence = turns
    .reverse()
    .map((t) => ({ seq: t.seq, question: excerpt(t.question, chatId), answer: excerpt(t.answer, chatId) }));
  return { chat, evidence, evidenceHash: digest(evidence) };
}
export async function handoffChoices(
  headers: Headers,
  s: Scope,
  chatId: string,
  offset = 0,
): Promise<Choices> {
  await memberRole(s);
  const [sample, pins, canList] = await Promise.all([
    source(prisma, s, chatId),
    pinChoices(headers, s, offset),
    allowed(headers, 'project.members.manage', s.workspaceId),
  ]);
  const members = canList
    ? await prisma.authUser.findMany({
        where: {
          id: { not: s.actorId },
          mustChangePassword: false,
          AND: [
            { OR: [{ banned: false }, { banExpires: { lte: new Date() } }] },
            {
              OR: [
                { ownedProjects: { some: { id: s.workspaceId } } },
                {
                  projectMemberships: {
                    some: { projectId: s.workspaceId, role: { in: ['owner', 'editor', 'viewer'] } },
                  },
                },
              ],
            },
          ],
        },
        select: { id: true, name: true },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        take: 100,
      })
    : [];
  return {
    members,
    pins,
    evidence: sample.evidence,
    evidenceHash: sample.evidenceHash,
    goal: sample.chat.goal,
    acceptance: sample.chat.acceptance,
  };
}
export async function sendHandoff(headers: Headers, s: Scope, c: Send) {
  const roles = await participants(s, s.actorId, c.recipientId);
  const pins = await resolvePins(headers, s, c.recipientId, c.pins);
  const hash = digest(c);
  return prisma.$transaction(async (tx) => {
    await lockParticipants(tx, s.workspaceId, roles);
    const snapshot = await source(tx, s, c.chatId, true);
    const [old] = await tx.$queryRaw<
      { request_hash: string }[]
    >`SELECT request_hash FROM workbench_chat_handoffs
      WHERE workspace_id=${s.workspaceId} AND sender_id=${s.actorId} AND id=${c.id}`;
    if (old?.request_hash === hash) return { id: c.id };
    if (snapshot.evidenceHash !== c.evidenceHash)
      throw new WorkbenchProblem(409, '近两轮证据已变化，请刷新预览后提交。');
    continuationQuestion(s.workspaceId, { ...c, evidence: snapshot.evidence, pins });
    const created = await tx.$executeRaw`INSERT INTO workbench_chat_handoffs
      (id,workspace_id,sender_id,recipient_id,request_hash,agent_id,agent_version,goal,next_step,acceptance,evidence,pins,expires_at)
      VALUES (${c.id},${s.workspaceId},${s.actorId},${c.recipientId},${hash},${snapshot.chat.agent_id},${snapshot.chat.version},
        ${c.goal},${c.nextStep},${c.acceptance},${JSON.stringify(snapshot.evidence)}::jsonb,${JSON.stringify(pins)}::jsonb,
        clock_timestamp() + ${c.days}::int * interval '1 day') ON CONFLICT (id) DO NOTHING`;
    if (!created) {
      const r = await row(tx, s, c.id);
      if (r.sender_id !== s.actorId || r.request_hash !== hash)
        throw new WorkbenchProblem(409, '请求编号已经使用。');
    }
    return { id: c.id };
  });
}
export async function listHandoffs(s: Scope, offset = 0) {
  await memberRole(s);
  const rows = await prisma.$queryRaw<
    Row[]
  >`SELECT h.id,h.sender_id,h.recipient_id,h.state,h.destination_chat_id,h.expires_at,
    h.expires_at<=clock_timestamp() AS expired,sender.name AS sender,recipient.name AS recipient
    FROM workbench_chat_handoffs h ${names} WHERE ${visible(s)} ORDER BY h.created_at DESC,h.id LIMIT 21 OFFSET ${offset}`;
  return { rows: rows.slice(0, 20).map((r) => view(s, r)), more: rows.length > 20 };
}
async function brief(headers: Headers, s: Scope, r: Row): Promise<Brief> {
  const pins = await resolvePins(
    headers,
    s,
    r.sender_id === s.actorId ? r.recipient_id : r.sender_id,
    r.pins,
  );
  if (pins.some((p, i) => p.digest !== r.pins[i].digest || p.version !== r.pins[i].version)) throw missing();
  return { goal: r.goal, nextStep: r.next_step, acceptance: r.acceptance, evidence: r.evidence, pins };
}
export async function handoffDetail(headers: Headers, s: Scope, id: string) {
  await memberRole(s);
  const r = await row(prisma, s, id);
  const item = view(s, r);
  if (item.status !== 'pending') return item;
  let packet: Brief;
  try {
    await participants(s, r.sender_id, r.recipient_id);
    packet = await brief(headers, s, r);
  } catch (error) {
    // The sender can still withdraw an invitation if its recipient or a pinned result lost access.
    if (r.sender_id === s.actorId && error instanceof WorkbenchProblem && [403, 404].includes(error.status))
      return view(s, await row(prisma, s, id));
    throw error;
  }
  const current = view(s, await row(prisma, s, id));
  if (current.status === 'pending') current.brief = packet;
  return current;
}
export async function revokeHandoff(s: Scope, id: string) {
  await memberRole(s);
  const n =
    await prisma.$executeRaw`UPDATE workbench_chat_handoffs SET state='revoked',goal='',next_step='',acceptance='',evidence='[]'::jsonb,pins='[]'::jsonb
    WHERE workspace_id=${s.workspaceId} AND id=${id} AND sender_id=${s.actorId} AND (state='revoked' OR (state='pending' AND expires_at>clock_timestamp()))`;
  if (!n) throw new WorkbenchProblem(409, '交接已处理或无权撤回。');
  return { id };
}
export function continuationQuestion(ws: string, b: Brief) {
  const question = [
    '交接目标：' + b.goal,
    '下一步：' + b.nextStep,
    '验收条件：' + b.acceptance,
    ...b.evidence.map((e) => '原任务第 ' + e.seq + ' 轮摘录\n提问：' + e.question + '\n答复：' + e.answer),
    ...b.pins.map(
      (p) =>
        [...p.title].slice(0, 85).join('') +
        ' · v' +
        p.version +
        '\n' +
        pinHref(ws, p) +
        '\n摘要：' +
        p.digest,
    ),
  ].join('\n\n');
  if (question.length > limits.instruction)
    throw new WorkbenchProblem(422, '交接内容过长，请精简后重新交接。');
  return question;
}
export async function acceptHandoff(headers: Headers, s: Scope, id: string) {
  await memberRole(s);
  const preview = await row(prisma, s, id);
  if (preview.recipient_id !== s.actorId) throw missing();
  if (preview.state === 'accepted') return { chatId: preview.destination_chat_id! };
  if (preview.state !== 'pending' || preview.expired) throw new WorkbenchProblem(409, '交接已撤回或过期。');
  const roles = await participants(s, preview.sender_id, preview.recipient_id);
  const packet = await brief(headers, s, preview);
  const question = continuationQuestion(s.workspaceId, packet);
  return prisma.$transaction(
    async (tx) => {
      await lockParticipants(tx, s.workspaceId, roles);
      const r = await row(tx, s, id, true);
      if (r.recipient_id !== s.actorId) throw missing();
      if (r.state === 'accepted') return { chatId: r.destination_chat_id! };
      if (r.state !== 'pending' || r.expired) throw new WorkbenchProblem(409, '交接已撤回或过期。');
      if (r.request_hash !== preview.request_hash) throw missing();
      const chatId = randomUUID(),
        turnId = randomUUID();
      const changed =
        await tx.$executeRaw`UPDATE workbench_chat_handoffs SET state='accepted',destination_chat_id=${chatId},accepted_at=clock_timestamp(),
        goal='',next_step='',acceptance='',evidence='[]'::jsonb,pins='[]'::jsonb
      WHERE id=${id} AND workspace_id=${s.workspaceId} AND recipient_id=${s.actorId} AND state='pending' AND expires_at>clock_timestamp()`;
      if (!changed) throw new WorkbenchProblem(409, '交接已过期。');
      const inserted =
        await tx.$executeRaw`INSERT INTO workbench_chats(workspace_id,actor_id,id,agent_id,version,agent_name,title,goal,acceptance,turn_count)
      SELECT ${s.workspaceId},${s.actorId},${chatId},agent_id,version,definition->>'name',${'交接 · ' + [...r.goal].slice(0, 48).join('')},${r.goal},${r.acceptance},1
      FROM workbench_agent_releases WHERE workspace_id=${s.workspaceId} AND agent_id=${r.agent_id} AND version=${r.agent_version}`;
      if (!inserted) throw new WorkbenchProblem(409, '原任务的助手发布版本已不可用。');
      await tx.$executeRaw`INSERT INTO workbench_chat_turns(id,workspace_id,actor_id,chat_id,seq,request_id,question,context)
      VALUES (${turnId},${s.workspaceId},${s.actorId},${chatId},1,${id},${question},${conversationContext([], packet)})`;
      return { chatId };
    },
    { timeout: 15000 },
  );
}
export function chatHandoffInboxRows(workspaceId: string, actorId: string) {
  return Prisma.sql`SELECT 'chat_handoff'::text AS kind,h.id,''::text AS detail,'待确认的对话交接'::text AS title,h.created_at AS updated
    FROM workbench_chat_handoffs h JOIN projects proj ON proj.id=h.workspace_id
    WHERE h.workspace_id=${workspaceId} AND h.recipient_id=${actorId} AND h.state='pending' AND h.expires_at>clock_timestamp()
      AND (proj.owner_id=h.recipient_id OR EXISTS (SELECT 1 FROM project_memberships m WHERE m.project_id=h.workspace_id AND m.user_id=h.recipient_id AND m.role IN ('owner','editor','viewer')))
      AND (proj.owner_id=h.sender_id OR EXISTS (SELECT 1 FROM project_memberships m WHERE m.project_id=h.workspace_id AND m.user_id=h.sender_id AND m.role IN ('owner','editor','viewer')))`;
}
