import { z } from 'zod';
import { prisma } from '@/lib/db/client';
import { projectRoleForUser } from '@/lib/auth/authorization';
import { WorkbenchProblem, recheckWorkbenchActor, type WorkbenchAccess } from '../access';

type Scope = Pick<WorkbenchAccess, 'actorId' | 'workspaceId'>;
const cap = z.number().int().nonnegative().max(1_000_000_000_000).nullable();
const fee = z.number().min(0).max(1000000);
export const rateRow = z.strictObject({ input: fee, output: fee, cached: fee });
const rateBook = z
  .record(
    z
      .string()
      .min(1)
      .max(160)
      .regex(/^[A-Za-z0-9_.:/-]+$/),
    rateRow,
  )
  .refine(
    (r) =>
      Object.keys(r).length <= 128 &&
      !Object.keys(r).some((k) => ['__proto__', 'prototype', 'constructor'].includes(k)),
  );
export type RateBook = z.infer<typeof rateBook>;
export const limitsInput = z.strictObject({
  revision: z.number().int().nonnegative(),
  monthlyTokens: cap,
  monthlyImageCents: cap,
  rates: rateBook,
  storageBytes: cap,
  privateChatDays: z.number().int().min(7).max(3650).nullable(),
});

export async function requireOwner(s: Scope) {
  await recheckWorkbenchActor(s.workspaceId, s.actorId, 'edit');
  if (
    s.workspaceId === 'account:' + s.actorId ||
    (await projectRoleForUser(s.actorId, s.workspaceId)) === 'owner'
  )
    return;
  throw new WorkbenchProblem(403, '请由当前工作空间负责人管理预算和保留期限。');
}
export async function policyView(ws: string) {
  const [row] = await prisma.$queryRaw<
    {
      revision: number;
      monthlyTokens: number | null;
      monthlyImageCents: number | null;
      rates: RateBook;
      storageBytes: number | null;
      privateChatDays: number | null;
      tokens: number;
      images: number;
      storage: number;
    }[]
  >`
    SELECT COALESCE(p.revision,0) AS revision, COALESCE(p.rates,'{}'::jsonb) AS rates,p.monthly_tokens::float8 AS "monthlyTokens",p.monthly_image_cents::float8 AS "monthlyImageCents",
    p.storage_bytes::float8 AS "storageBytes",p.private_chat_days AS "privateChatDays",wb_monthly_tokens(${ws})::float8 tokens,
    wb_monthly_images(${ws})::float8 images,wb_space_storage(${ws})::float8 storage
    FROM (VALUES(1)) dummy(x) LEFT JOIN workbench_space_policies p ON p.workspace_id=${ws}`;
  return row;
}
export async function savePolicy(s: Scope, input: z.output<typeof limitsInput>) {
  await requireOwner(s);
  const { revision, monthlyTokens, monthlyImageCents, storageBytes, privateChatDays, rates } = input;
  const rows = await prisma.$queryRaw<{ revision: number }[]>`INSERT INTO workbench_space_policies AS p
    (workspace_id,revision,monthly_tokens,monthly_image_cents,storage_bytes,private_chat_days,rates,updated_by)
    SELECT ${s.workspaceId},1,${monthlyTokens}::bigint,${monthlyImageCents}::bigint,${storageBytes}::bigint,${privateChatDays}::int,${JSON.stringify(rates)}::jsonb,${s.actorId}
    WHERE ${revision}=0 OR EXISTS (SELECT FROM workbench_space_policies WHERE workspace_id=${s.workspaceId})
    ON CONFLICT (workspace_id) DO UPDATE SET revision=p.revision+1, monthly_tokens=EXCLUDED.monthly_tokens,
    monthly_image_cents=EXCLUDED.monthly_image_cents,storage_bytes=EXCLUDED.storage_bytes,private_chat_days=EXCLUDED.private_chat_days,
    rates=EXCLUDED.rates,updated_at=now(),updated_by=EXCLUDED.updated_by WHERE p.revision=${revision} RETURNING revision`;
  if (!rows.length) throw new WorkbenchProblem(409, '设置已更新，请刷新后再保存。');
  return rows[0];
}
