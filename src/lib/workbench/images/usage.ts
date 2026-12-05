import { prisma } from '@/lib/db/client';
import { owned } from './plans';
import type { ImageScope, ImageUsage } from './contracts';

export async function monthlyImageUsage(scope: ImageScope): Promise<ImageUsage> {
  const [row] = await prisma.$queryRaw<
    {
      submitted: number;
      completed: number;
      charged: bigint;
      held: bigint;
      pending: number;
    }[]
  >`SELECT count(*)::int AS submitted, count(*) FILTER (WHERE state = 'complete')::int AS completed,
       COALESCE(sum(actual_cents), 0) AS charged,
       COALESCE(sum(cap_cents) FILTER (WHERE actual_cents IS NULL), 0) AS held,
       count(*) FILTER (WHERE actual_cents IS NULL)::int AS pending
     FROM workbench_image_plans WHERE ${owned(scope)}
       AND confirmed_at >= (date_trunc('month', CURRENT_TIMESTAMP AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')`;
  return {
    submitted: row.submitted,
    completed: row.completed,
    chargedCents: Number(row.charged),
    heldCents: Number(row.held),
    awaitingReceipt: row.pending,
  };
}
