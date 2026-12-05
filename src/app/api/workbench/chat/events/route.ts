import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { requireWorkbenchAccess, WorkbenchProblem } from '@/lib/workbench/access';
import { agentRoute, jsonBody } from '@/lib/workbench/agents/http';
import { invalidBrowserMutation } from '@/lib/workbench/request-origin';
import { decision, eventCursor, type EventPage } from '@/lib/workbench/chat/events/contracts';
import { decideTurn, readEvents } from '@/lib/workbench/chat/events/store';

export const dynamic = 'force-dynamic';
const place = (q: URLSearchParams) => ({
  chatId: z.uuid().parse(q.get('chat_id')),
  id: z.uuid().parse(q.get('turn_id')),
});
const encode = new TextEncoder();

export function GET(req: Request) {
  return agentRoute(req, 'read', async (scope, query) => {
    const p = { ...scope, ...place(query) };
    let cursor = eventCursor.parse(req.headers.get('last-event-id') ?? query.get('cursor') ?? '0');
    let page: EventPage | undefined = await readEvents(p, cursor);
    if (query.get('stream') !== '1') return page;
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, req.signal]);
    const deadline = Date.now() + 20_000;
    let pollMs = 0;
    let lastState = '';
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (signal.aborted || Date.now() > deadline) {
          controller.close();
          return;
        }
        if (!page) {
          if (pollMs) await delay(pollMs, undefined, { signal });
          const live = await requireWorkbenchAccess(req.headers, p.workspaceId, 'read');
          if (live.actorId !== p.actorId) throw new WorkbenchProblem(403, '会话已变更。');
          page = await readEvents(p, cursor);
        }
        if (stop.signal.aborted) return;
        if (req.signal.aborted) {
          controller.close();
          return;
        }
        const { entries, more, ...state } = page;
        page = undefined;
        let frames = '';
        for (const entry of entries) {
          frames += 'id: ' + entry.id + '\nevent: entry\ndata: ' + JSON.stringify(entry) + '\n\n';
          cursor = entry.id;
        }
        const snapshot = JSON.stringify({ ...state, more });
        if (snapshot !== lastState) {
          frames += 'event: state\ndata: ' + snapshot + '\n\n';
          lastState = snapshot;
        }
        if (!frames) frames = ': keep-alive\n\n';
        controller.enqueue(encode.encode(frames));
        pollMs = more ? 0 : state.waiting ? 2500 : 750;
        if (!more && !['running', 'queued'].includes(state.status)) controller.close();
      },
      cancel() {
        stop.abort();
      },
    });
    return new Response(body, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'private, no-store, no-transform',
        'X-Accel-Buffering': 'no',
      },
    });
  });
}

export function POST(req: Request) {
  return agentRoute(req, 'run', async (scope, query) => {
    if (invalidBrowserMutation(req)) throw new WorkbenchProblem(403, '请从当前工作台提交。');
    return decideTurn({ ...scope, ...place(query) }, decision.parse(await jsonBody(req)));
  });
}
