import type { Prisma } from '@prisma/client';
import { WorkbenchProblem } from '@/lib/workbench/access';

export type ChargeQuote = { model: string; inputs: number; outputs: number; hits?: number } | { cents: number };

async function price(tx: Prisma.TransactionClient, operation: string, quote: ChargeQuote, final = false) {
  if ('cents' in quote) {
    if (!Number.isSafeInteger(quote.cents) || quote.cents < 0) throw new WorkbenchProblem(422, '图片费用无效。');
    return quote.cents;
  }
  const [row] = await tx.$queryRaw<{ cents: number | null; cache_known: boolean }[]>`SELECT wb_turn_text_price(
    b.rates->${quote.model}::text, ${quote.inputs}::int, ${quote.outputs}::int, ${quote.hits ?? null}::int
    )::float8 AS cents, (b.rates->${quote.model}::text->'input' = b.rates->${quote.model}::text->'cached') AS cache_known FROM workbench_agent_operations o JOIN workbench_agent_turn_budgets b ON b.id=o.turn_budget_id
    WHERE o.id=${operation}`;
  if (row?.cents == null || !Number.isSafeInteger(row.cents)) throw new WorkbenchProblem(422, '缺少冻结费率或费用上界，无法限额运行。');
  if (final && quote.hits === undefined && !row.cache_known) return null;
  return row.cents;
}

// Reservation and dispatch claim commit together for an image. For text the claim precedes transport.
export async function reserveTurnCharge(tx: Prisma.TransactionClient, operation: string, key: string, quote: ChargeQuote) {
  const cents = await price(tx, operation, quote);
  if (cents === null) throw new WorkbenchProblem(422, '无法预留未知费用。');
  const changed = await tx.$executeRaw`UPDATE workbench_agent_turn_budgets b SET remaining_cents=remaining_cents-${cents}::bigint
    FROM workbench_agent_operations o WHERE o.id=${operation} AND b.id=o.turn_budget_id AND b.remaining_cents>=${cents}::bigint`;
  if (!changed) throw new WorkbenchProblem(429, '本轮人民币预算余额不足，已阻止调用。');
  const inserted = await tx.$executeRaw`INSERT INTO workbench_agent_turn_charges(operation_id,attempt_key,held_cents)
    VALUES (${operation},${key},${cents}) ON CONFLICT DO NOTHING`;
  if (!inserted) throw new WorkbenchProblem(409, '此费用操作已预留，请查询原操作。');
}

export async function settleTurnCharge(tx: Prisma.TransactionClient, operation: string, key: string, quote: ChargeQuote) {
  const cents = await price(tx, operation, quote, true);
  if (cents === null) return;
  // Unknown outcomes never enter settlement. Replayed receipts cannot return the balance twice.
  await tx.$executeRaw`WITH settled AS (
    UPDATE workbench_agent_turn_charges SET actual_cents=${cents}::bigint WHERE operation_id=${operation}
    AND attempt_key=${key} AND actual_cents IS NULL AND held_cents>=${cents}::bigint RETURNING held_cents-actual_cents AS refund
  ) UPDATE workbench_agent_turn_budgets b SET remaining_cents=b.remaining_cents+settled.refund
    FROM workbench_agent_operations o,settled WHERE o.id=${operation} AND b.id=o.turn_budget_id`;
}
