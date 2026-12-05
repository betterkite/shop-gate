'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { openTurn, type TurnStatus } from '@/lib/workbench/chat/contracts';
import type { Entry, EventPage } from '@/lib/workbench/chat/events/contracts';

type State = Omit<EventPage, 'entries'>;
export function useTurnFeed(
  endpoint: string,
  status: TurnStatus,
  roundKey: number,
  setError: (message: string) => void,
) {
  const router = useRouter();
  const [entries, setEntries] = useState<Entry[]>([]);
  const [state, setState] = useState<State>();
  const [reconnecting, setReconnecting] = useState(false);
  const last = useRef('0');
  useEffect(() => {
    const controller = new AbortController();
    let stream: EventSource | undefined;
    let live = true;
    const append = (batch: Entry[]) => {
      if (!live) return;
      const fresh = batch.filter((e) => BigInt(e.id) > BigInt(last.current));
      if (!fresh.length) return;
      last.current = fresh[fresh.length - 1].id;
      setEntries((prev) => [...prev, ...fresh]);
    };
    async function connect() {
      if (openTurn(status)) {
        stream = new EventSource(endpoint + '&stream=1&cursor=' + last.current);
        stream.onopen = () => {
          if (live) setReconnecting(false);
        };
        stream.onerror = () => {
          if (!live) return;
          const closed = stream?.readyState === EventSource.CLOSED;
          setReconnecting(!closed);
          if (closed) setError('事件连接已关闭，请核对登录状态后重试读取。');
        };
        stream.addEventListener('entry', (e) => append([JSON.parse((e as MessageEvent<string>).data)]));
        stream.addEventListener('state', (e) => {
          if (!live) return;
          const next: State = JSON.parse((e as MessageEvent<string>).data);
          setState(next);
          if (!next.more && !['queued', 'running'].includes(next.status)) {
            stream?.close();
            router.refresh();
          }
        });
      } else {
        for (;;) {
          const res = await fetch(endpoint + '&cursor=' + last.current, {
            cache: 'no-store',
            signal: controller.signal,
          });
          if (!res.ok) throw new Error('回放暂时无法读取。');
          const { entries: batch, ...next }: EventPage = await res.json();
          if (!live) return;
          append(batch);
          setState(next);
          if (!next.more) break;
        }
      }
    }
    void connect().catch((e) => {
      if (live) setError(e instanceof Error ? e.message : '回放暂时无法读取。');
    });
    return () => {
      live = false;
      stream?.close();
      controller.abort();
    };
  }, [endpoint, status, roundKey, router, setError]);
  return { entries, state, setState, reconnecting };
}
