import { limits } from '@/lib/workbench/agents/contracts';

export const historyPairs = 6;
type Pair = { question: string; answer: string };
type Message = { role: 'user' | 'assistant'; content: string };
const encode = (messages: Message[]) => JSON.stringify({ messages });
const messagesFor = ({ question, answer }: Pair): Message[] => [
  { role: 'user', content: question },
  { role: 'assistant', content: answer },
];

// Rows arrive newest first. Keep adjacent pairs together and serialize only server-assigned roles.
export function conversationContext(rows: Pair[]): string {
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
