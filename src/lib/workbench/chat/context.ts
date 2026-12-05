import type { AttachmentMaterial } from './file-contracts';
import { limits } from '@/lib/workbench/agents/contracts';

export const historyPairs = 6;
type Pair = { question: string; answer: string };
type Message = { role: 'user' | 'assistant'; content: string };
const messagesFor = ({ question, answer }: Pair): Message[] => [
  { role: 'user', content: question },
  { role: 'assistant', content: answer },
];

function attachmentContext(materials: AttachmentMaterial[]) {
  // Divide the serialized budget across chosen files, counting JSON escapes. The
  // remaining context holds the conversation goal and the newest complete pairs.
  const perFile = Math.floor(4700 / Math.max(1, materials.length));
  return materials.map(m => {
    const meta = { kind: m.kind, id: m.id, name: m.name, mime: m.mime,
      ...(m.kind === 'reference' && { referenceId: m.id, width: m.width, height: m.height,
        visualAccess: '仅在本次请求另附缩略图时可以识图，否则请说明仅有参考编号和尺寸。' }) };
    if (m.excerpt === undefined) return meta;
    const points = [...m.excerpt];
    let lo = 0, hi = points.length;
    const available = perFile - JSON.stringify(meta).length - 40;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (JSON.stringify(points.slice(0, mid).join('')).length <= available) lo = mid;
      else hi = mid - 1;
    }
    return { ...meta, excerpt: points.slice(0, lo).join(''), truncated: Boolean(m.clipped || lo < points.length) };
  });
}

// Rows arrive newest first. Keep adjacent pairs together and serialize only server-assigned roles.
export function conversationContext(rows: Pair[], brief?: { goal?: string; acceptance?: string }, materials: AttachmentMaterial[] = []): string {
  const intent = brief && (brief.goal || brief.acceptance) ? { goal: brief.goal, acceptance: brief.acceptance } : undefined;
  const attachments = attachmentContext(materials);
  const encode = (messages: Message[]) => JSON.stringify({ messages, ...(intent && { intent }), ...(attachments.length && { attachments }) });
  let messages: Message[] = [];
  for (const pair of rows.slice(0, historyPairs)) {
    const recent = messagesFor(pair);
    const candidate = [...recent, ...messages];
    if (encode(candidate).length <= limits.context) {
      messages = candidate;
      continue;
    }
    if (!messages.length) {
      // A single large turn can exceed the adapter budget even after JSON escaping.
      // Retain the largest fitting prefix of both messages, on Unicode code point boundaries.
      const points = recent.map((m) => [...m.content]);
      let low = 0,
        high = Math.max(...points.map((p) => p.length));
      while (low <= high) {
        const cap = Math.floor((low + high) / 2);
        const clipped = recent.map((m, i) => ({
          role: m.role,
          content: points[i].length <= cap ? m.content : points[i].slice(0, cap).join('') + '…',
        }));
        if (encode(clipped).length <= limits.context) {
          messages = clipped;
          low = cap + 1;
        } else high = cap - 1;
      }
    }
    break;
  }
  return encode(messages);
}
