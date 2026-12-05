import { createHash } from 'node:crypto';
import type { PiAgentEvent, PiAgentTool } from '@/lib/agent/types';
import type { AgentStage } from '@/lib/workbench/agents/contracts';
import { planHref, imageId } from '@/lib/workbench/images/contracts';
import { chatFileHref } from '../file-contracts';
import { referencePath } from '@/lib/workbench/library/types';
import { cardSchema, compactionCounts, type ChatEvent, type Source } from './contracts';

export function clarificationTool(): PiAgentTool {
  return {
    name: 'request_clarification',
    terminal: true,
    effect: 'pure',
    idempotency: 'intrinsic',
    description: '仅在缺少继续任务所需的信息时暂停，要求用户填写问题卡。字段可为自由文本或列出可选值。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['question', 'fields'],
      properties: {
        question: { type: 'string', maxLength: 220 },
        fields: {
          type: 'array',
          minItems: 1,
          maxItems: 3,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['label'],
            properties: {
              label: { type: 'string', maxLength: 80 },
              options: { type: 'array', minItems: 2, maxItems: 6, items: { type: 'string', maxLength: 80 } },
            },
          },
        },
      },
    },
    parseInput: (value) => cardSchema.parse(value),
    execute: (value) => ({ ok: true, data: cardSchema.parse(value) }),
  };
}

const object = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const short = (v: unknown, n: number) =>
  typeof v === 'string' ? Array.from(v.replaceAll('\0', '').toWellFormed()).slice(0, n).join('') : '';
function webLink(value: unknown) {
  if (typeof value !== 'string' || value.length > 2048) return;
  const u = URL.parse(value);
  if (u && ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password) return u.href;
}

// Only source fields from known host tools become receipts. Arguments, raw tool output and private reasoning are excluded.
export function toolSources(name: string, data: unknown, ws: string): Source[] {
  const value = object(data);
  if (name === 'read_turn_attachment' && imageId.safeParse(value.fileId).success && Array.isArray(value.hits)) {
    const title = short(value.name, 120);
    if (!title || typeof value.contentSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.contentSha256)) return [];
    const id = String(value.fileId);
    return value.hits.slice(0, 4).flatMap(item => {
      const hit = object(item);
      const location = short(hit.location, 160);
      return location ? [{ title: title + ' · ' + location, reference: '附件 ' + id + ' · ' + location,
        href: chatFileHref(ws, { kind: 'file', id }), excerpt: short(hit.text, 320),
        sha256: String(value.contentSha256), digestOf: 'content' as const }] : [];
    });
  }
  if (name === 'prepare_product_image' && imageId.safeParse(value.planId).success) {
    const id = String(value.planId);
    return [{ title: '商品图方案 · 查看报价并确认', reference: id, href: planHref(ws, id) }];
  }
  if (name === 'marketplace_report' && Array.isArray(value.series)) {
    return value.series.slice(0, 30).flatMap((row) => {
      const { day, report: data } = object(row);
      const report = object(data);
      if (
        typeof report.source !== 'string' ||
        !Number.isSafeInteger(report.revision) ||
        typeof day !== 'string'
      )
        return [];
      const title = short(value.store, 80) + ' · ' + short(value.site, 40) + ' · ' + short(day, 10);
      return [
        {
          title,
          reference: title + ' · ' + short(report.source, 240) + ' · v' + Number(report.revision),
          href: webLink(report.source),
        },
      ];
    });
  }
  const rows = name === 'search_library' ? value.hits : name === 'search_web' ? value.sources : undefined;
  if (!Array.isArray(rows)) return [];
  return rows.slice(0, 5).flatMap((item) => {
    const hit = object(item);
    const label = short(hit.title, 160);
    const title = name === 'search_library' && hit.kind === 'library' && hit.location
      ? label + ' · ' + short(hit.location, 160) : label;
    const href =
      name === 'search_library' &&
      hit.kind === 'library' &&
      typeof hit.id === 'string' &&
      Number.isSafeInteger(hit.version)
        ? referencePath(ws, hit.id, Number(hit.version))
        : webLink(hit.url);
    const reference = name === 'search_web' ? href : short(hit.reference, 400);
    if (!title || !reference) return [];
    const excerpt = short(hit.excerpt ?? hit.text, 360);
    const hash =
      typeof hit.contentSha256 === 'string' && /^[a-f0-9]{64}$/.test(hit.contentSha256)
        ? hit.contentSha256
        : undefined;
    const digest: Pick<Source, 'digestOf' | 'sha256'> = hash
      ? { digestOf: 'content', sha256: hash }
      : excerpt
        ? { digestOf: 'excerpt', sha256: createHash('sha256').update(excerpt).digest('hex') }
        : {};
    return [{ title, reference, href, excerpt, ...digest }];
  });
}

export function stageProjection(stage: AgentStage, ws: string, emit: (event: ChatEvent) => Promise<void>) {
  let buffer = '',
    turn = 0,
    since = 0;
  const flush = async () => {
    if (!buffer) return;
    const text = buffer.replaceAll('\0', '').toWellFormed();
    buffer = '';
    since = Date.now();
    await emit({ type: stage === 'planning' ? 'thought' : 'text', stage, turn, text });
  };
  return {
    flush,
    async handle(event: PiAgentEvent) {
      if (event.type === 'text_delta') {
        if (turn !== event.turn) await flush();
        turn = event.turn;
        buffer += event.delta;
        if (!/[\uD800-\uDBFF]$/.test(buffer) && (buffer.length >= 256 || Date.now() - since >= 125))
          await flush();
      } else if (event.type === 'context_compacted') {
        await flush();
        await emit({ type: 'context_compacted', stage, turn: event.turn, ...compactionCounts.parse(event) });
      } else if (event.type === 'tool_completed' || event.type === 'tool_failed') {
        await flush();
        if (event.toolCall.name === 'request_clarification' && event.type === 'tool_completed') {
          await emit({ type: 'clarification', card: cardSchema.parse(event.result.data) });
        } else {
          const sources =
            event.type === 'tool_completed' ? toolSources(event.toolCall.name, event.result.data, ws) : [];
          for (let i = 0; i < Math.max(1, sources.length); i += 5) {
            await emit({
              type: 'tool',
              name: event.toolCall.name,
              success: event.type === 'tool_completed',
              sources: sources.slice(i, i + 5),
            });
          }
        }
      } else if (event.type === 'assistant_message' || event.type === 'run_finished') await flush();
    },
  };
}
