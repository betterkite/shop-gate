import { z } from 'zod';
import { ledgerRowSchema } from '../overview-contracts';
import { Prisma, type PrismaClient } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { hashPiAgentProvenance } from '@/lib/services/pi-agent-provenance';
import { recheckBiAgentSession, type BiAgentAuthority } from './authorization';
import { authorizeBiAgentRun } from './requests';
import { BiAgentProblem, biAgentPageScopeSchema } from './contracts';
import { BI_AGENT_CHART_MAX_ROWS, biAgentAnswerSchema, biAgentLedgerPageSchema, scopedBiAgentQuery, type BiAgentLedgerPage } from './result-contracts';
import { readBiAgentLedger } from './ledger';

import { writeFenced, assertBiAgentResultFence, type BiAgentResultFence } from './fence';
export { assertBiAgentResultFence, type BiAgentResultFence } from './fence';
import { operatingMethod } from './operating-methods';
import { definitionsForAnswer } from './metric-sources';

const problem = () => new BiAgentProblem('BI_AGENT_CONFLICT', 409, '分析执行已变化或结果不完整，请重新提问。');
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
const MAX_RESULT_BYTES = 128 * 1024 * 1024;

function metadata(page: BiAgentLedgerPage) {
  const { rows: _rows, page: _page, page_size: _size, ...rest } = page;
  void _rows; void _page; void _size; return rest;
}

/** All pages are saved before an evidence ID may be used in an answer. The
 * provider receives a bounded preview; the user can read the entire snapshot. */
export async function collectBiAgentResult(fence: BiAgentResultFence, operationId: string, raw: unknown,
  signal: AbortSignal, dependencies: { client?: PrismaClient; read?: typeof readBiAgentLedger } = {}) {
  if (!/^[A-Za-z0-9_.:-]{1,240}$/.test(operationId)) throw problem();
  const client = dependencies.client ?? prisma;
  const authorized = await authorizeBiAgentRun(fence.runId, client);
  const query = scopedBiAgentQuery(authorized.pageScope, raw);
  await assertBiAgentResultFence(fence, client);
  const existing = await client.biAgentResult.findUnique({ where: { runId_operationId: { runId: fence.runId, operationId } } });
  if (existing) {
    if (!existing.complete || hashPiAgentProvenance(existing.query) !== hashPiAgentProvenance(query)) throw problem();
    signal.throwIfAborted();
    await writeFenced(fence, client, async () => undefined);
    const first = await client.biAgentResultPage.findUnique({ where: { resultId_page: { resultId: existing.id, page: 1 } } });
    return { evidence_id: existing.id, query: existing.query, metadata: existing.metadata,
      total: existing.total, preview: Array.isArray(first?.rows) ? first.rows.slice(0, 20) : [], complete: true };
  }
  let resultId: string | undefined, fingerprint: string | undefined, received = 0, bytes = 0;
  let initial: BiAgentLedgerPage | undefined;
  const keys = new Set<string>();
  for (let pageNumber = 1; ; pageNumber++) {
    signal.throwIfAborted();
    // Recheck cancellation/session on every page, not just at model-turn boundaries.
    const current = await authorizeBiAgentRun(fence.runId, client);
    const data = biAgentLedgerPageSchema.parse(await (dependencies.read ?? readBiAgentLedger)(current.authority,
      authorized.datasetId, authorized.request.datasetVersion, { ...query, page: pageNumber, page_size: 100 }, signal));
    if (data.workspace_id !== current.authority.workspaceId || data.dataset_id !== authorized.datasetId
        || data.version !== authorized.request.datasetVersion || data.accounting_revision !== data.version
        || data.page !== pageNumber || data.range.refund_basis !== query.refund_basis
        || (query.start !== undefined && data.range.start !== query.start)
        || (query.end !== undefined && data.range.end !== query.end)) throw problem();
    const meta = metadata(data), hash = hashPiAgentProvenance(meta);
    if (fingerprint !== undefined && fingerprint !== hash) throw problem();
    fingerprint = hash;
    if (data.rows.length !== Math.min(100, Math.max(0, data.total - received))) throw problem();
    for (const row of data.rows) { if (keys.has(row.key)) throw problem(); keys.add(row.key); }
    bytes += Buffer.byteLength(JSON.stringify(data.rows));
    if (bytes > MAX_RESULT_BYTES) throw new BiAgentProblem('BI_AGENT_RESULT_LIMIT', 422,
      '本次结果超过分析容量，尚未生成完整答案；请缩小日期或对象范围后重试。');
    signal.throwIfAborted();
    await writeFenced(fence, client, async (tx) => {
      if (!resultId) {
        const created = await tx.biAgentResult.create({ data: { runId: fence.runId, operationId,
          query: json(query), metadata: json(meta), total: data.total } });
        resultId = created.id;
      }
      if (data.rows.length) await tx.biAgentResultPage.create({ data: { resultId, page: pageNumber,
        rows: json(data.rows), digest: hashPiAgentProvenance(data.rows) } });
      received += data.rows.length;
      const changed = await tx.biAgentResult.updateMany({ where: { id: resultId, complete: false,
        collected: received - data.rows.length }, data: { collected: received, complete: received === data.total } });
      if (changed.count !== 1) throw problem();
    });
    initial ??= data;
    if (received === data.total) break;
  }
  return { evidence_id: resultId!, query, metadata: metadata(initial!), total: received,
    preview: initial!.rows.slice(0, 20), complete: true };
}

export async function saveBiAgentAnswer(fence: BiAgentResultFence, value: unknown, client: PrismaClient = prisma) {
  const content = biAgentAnswerSchema.parse(value);
  if (/(?:数据集版本|数据版本|核算版本)(?:号)?[：:\s]*(?:为|是)?\s*\d{4}[-年]\d{1,2}[-月]\d{1,2}/u.test(content.text)) {
    throw new BiAgentProblem('BI_AGENT_INPUT_INVALID', 422, '版本应使用查询返回的数字。日期表示数据截止日，请更正名称后提交答案。');
  }
  return writeFenced(fence, client, async (tx) => {
    await definitionsForAnswer(tx, fence.runId, content);
    const evidence = await tx.biAgentResult.findMany({ where: { id: { in: content.evidence_ids }, runId: fence.runId, complete: true } });
    if (evidence.length !== content.evidence_ids.length) throw problem();
    if (content.target_draft || content.mapping_draft || content.cost_draft) {
      const draft = content.target_draft;
      if (draft?.profit_target === null) {
        if (!draft.clear_profit_target && draft.sales_target === undefined) throw new BiAgentProblem('BI_AGENT_INPUT_INVALID', 422,
          '草案没有待修改的金额。明确要求清空经营贡献目标时，请使用 clear_profit_target；保持原值时请省略该字段。');
        delete draft.profit_target;
      }
      const run = await tx.agentRun.findUniqueOrThrow({ where: { id: fence.runId }, select: {
        biRequest: { select: { sessionId: true, actorUserId: true, pageScope: true } }, scope: { select: { workspaceId: true } },
      } });
      if (!run.biRequest?.sessionId || !run.scope) throw problem();
      const authority = await recheckBiAgentSession(run.biRequest.sessionId, run.scope.workspaceId, 'manage', tx);
      if (authority.actorId !== run.biRequest.actorUserId) throw problem();
      const scope = biAgentPageScopeSchema.parse(run.biRequest.pageScope);
      if (content.cost_draft) {
        const draft = content.cost_draft;
        if (scope.module !== 'costs' || (draft.action === 'adjust' && (!scope.sku_ids.length ||
          (draft.level === 'store' && scope.store_ids.length !== 1) ||
          (draft.level === 'channel' && scope.channel_ids.length !== 1)))) {
          throw new BiAgentProblem('BI_AGENT_INPUT_INVALID', 422, '请在成本页选择需要维护的规格及适用范围后再准备草案。');
        }
      } else {
        const mapping = content.mapping_draft;
        const dimension = mapping ? 'listing' : 'store';
        const selected = mapping ? scope.listing_ids : scope.store_ids;
        const key = mapping?.listing_id ?? draft!.store_id;
        const reference = mapping?.listing_evidence ?? draft?.store_evidence;
        if (selected.length && !selected.includes(key)) throw problem();
        if (reference) {
          const { result_id, position } = reference;
          const result = evidence.find((item) => item.id === result_id);
          if (!result || (result.query as { dimension?: string }).dimension !== dimension || position > result.total) throw problem();
          const chunk = await tx.biAgentResultPage.findUnique({ where: { resultId_page: {
            resultId: result_id, page: Math.ceil(position / 100) } } });
          if (!chunk || !Array.isArray(chunk.rows) || hashPiAgentProvenance(chunk.rows) !== chunk.digest
              || ledgerRowSchema.parse(chunk.rows[(position - 1) % 100]).key !== key) throw problem();
        } else if (!selected.includes(key)) throw new BiAgentProblem('BI_AGENT_INPUT_INVALID', 422, mapping
          ? '请先选择平台商品，或引用本轮平台商品查询中对应的明细行。'
          : '请先查询当前范围的店铺明细，引用所选店铺所在行，或请用户先选择店铺。');
      }
    }
    for (const view of content.views) {
      const query = evidence.find((e) => e.id === view.result_id)!.query as { dimension: string; metrics: string[] };
      if (!query.metrics.includes(view.metric) || (view.kind === 'line' && !['day', 'week'].includes(query.dimension))) throw problem();
    }
    const previous = await tx.biAgentAnswer.findUnique({ where: { runId: fence.runId } });
    if (previous) {
      if (hashPiAgentProvenance(previous.content) !== hashPiAgentProvenance(content)) throw problem();
      return content;
    }
    await tx.biAgentAnswer.create({ data: { runId: fence.runId, content: json(content) } });
    return content;
  });
}

async function readableRun(authority: BiAgentAuthority, runId: string, client: PrismaClient) {
  const current = await recheckBiAgentSession(authority.sessionId, authority.workspaceId, 'read', client);
  if (current.actorId !== authority.actorId) throw problem();
  const run = await client.agentRun.findFirst({ where: { id: runId, actorUserId: current.actorId,
    biRequestId: { not: null }, scope: { workspaceId: current.workspaceId, kind: 'bi_dataset' } },
  select: { id: true, status: true, skillHash: true, scope: { select: { datasetId: true } }, biRequest: { select: { conversationId: true, datasetVersion: true, pageScope: true } } } });
  if (!run) throw new BiAgentProblem('BI_AGENT_NOT_FOUND', 404, '分析不存在或当前账号无权查看。');
  return run;
}

export async function readBiAgentAnswer(authority: BiAgentAuthority, runId: string, client: PrismaClient = prisma) {
  const run = await readableRun(authority, runId, client);
  if (run.status !== 'completed') return { status: run.status, answer: null };
  const answer = await client.biAgentAnswer.findUnique({ where: { runId } });
  if (!answer) throw problem();
  const content = biAgentAnswerSchema.parse(answer.content);
  const definitions = await definitionsForAnswer(client, runId, content);
  const scope = biAgentPageScopeSchema.parse(run.biRequest!.pageScope);
  const method = operatingMethod(scope.module);
  const used = await client.agentToolExecution.findMany({ where: { runId, status: 'succeeded',
    toolName: { in: ['metric_dictionary', 'query_ledger', 'read_result_page'] } },
    select: { toolName: true }, distinct: ['toolName'], orderBy: { toolName: 'asc' } });
  await readableRun(authority, runId, client);
  return { status: run.status, method: run.skillHash === 'sha256:' + hashPiAgentProvenance(method)
    ? { title: method.title, version: method.version, guidance: method.guidance, uri: method.uri } : null,
    reads: used.map(tool => tool.toolName), dataset_id: run.scope?.datasetId, conversation_id: run.biRequest!.conversationId, dataset_version: run.biRequest!.datasetVersion,
    page_scope: run.biRequest!.pageScope, answer: content, definitions };
}

export async function readBiAgentResultPage(authority: BiAgentAuthority, runId: string, resultId: string,
  page = 1, client: PrismaClient = prisma) {
  if (!Number.isSafeInteger(page) || page < 1 || page > 1_000_000) throw problem();
  const run = await readableRun(authority, runId, client);
  if (run.status !== 'completed') throw problem();
  const answer = await client.biAgentAnswer.findUnique({ where: { runId } });
  if (!answer || !biAgentAnswerSchema.parse(answer.content).evidence_ids.includes(resultId)) throw problem();
  return storedPage(runId, resultId, page, client);
}

/** Internal model paging still requires the same live request and fence. */
export async function inspectBiAgentResultPage(fence: BiAgentResultFence, resultId: string,
  page: number, client: PrismaClient = prisma) {
  if (!Number.isSafeInteger(page) || page < 1 || page > 1_000_000) throw problem();
  await writeFenced(fence, client, async () => undefined);
  return storedPage(fence.runId, resultId, page, client);
}
async function storedPage(runId: string, resultId: string, page: number, client: PrismaClient) {
  const result = await client.biAgentResult.findFirst({ where: { id: resultId, runId, complete: true } });
  if (!result) throw problem();
  const offset = (page - 1) * 20;
  const chunk = await client.biAgentResultPage.findUnique({ where: { resultId_page: { resultId, page: Math.floor(offset / 100) + 1 } } });
  if (offset < result.total && (!chunk || hashPiAgentProvenance(chunk.rows) !== chunk.digest)) throw problem();
  return { evidence_id: result.id, query: result.query, metadata: result.metadata,
    total: result.total, page, page_size: 20, rows: Array.isArray(chunk?.rows) ? chunk.rows.slice(offset % 100, offset % 100 + 20) : [] };
}

/** Chart reads never call the model or current ledger, and never call a preview
 * the full distribution. Larger snapshots retain their full paged evidence. */
export async function readBiAgentChart(authority: BiAgentAuthority, runId: string, resultId: string,
  client: PrismaClient = prisma) {
  await readBiAgentResultPage(authority, runId, resultId, 1, client);
  const result = await client.biAgentResult.findFirst({ where: { id: resultId, runId, complete: true } });
  if (!result || result.collected !== result.total) throw problem();
  const base = { evidence_id: result.id, query: result.query, metadata: result.metadata, total: result.total };
  if (result.total > BI_AGENT_CHART_MAX_ROWS) return { ...base, state: 'table_only' as const, rows: [] };
  const chunks = await client.biAgentResultPage.findMany({ where: { resultId }, orderBy: { page: 'asc' },
    take: Math.ceil(BI_AGENT_CHART_MAX_ROWS / 100) + 1 });
  const rows: z.infer<typeof ledgerRowSchema>[] = [];
  if (chunks.length !== Math.ceil(result.total / 100)) throw problem();
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    if (chunk.page !== i + 1 || hashPiAgentProvenance(chunk.rows) !== chunk.digest) throw problem();
    const values = z.array(ledgerRowSchema).parse(chunk.rows);
    if (values.length !== Math.min(100, result.total - rows.length)) throw problem();
    rows.push(...values);
  }
  if (rows.length !== result.total || new Set(rows.map((r) => r.key)).size !== rows.length) throw problem();
  // A long read must not disclose an answer after the session has been revoked.
  await readableRun(authority, runId, client);
  return { ...base, state: 'complete' as const, rows };
}
