'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import {
  chosenText,
  selections,
  type FlowChoice,
  type Selection,
  type Turn,
} from '@/lib/workbench/chat/contracts';
import { button, field, muted, primary, request } from './view';

const keyOf = (f: FlowChoice) => f.id + '/' + f.version;
export function ConvertTurn({ ws, chatId, turn }: { ws: string; chatId: string; turn: Turn }) {
  const [flows, setFlows] = useState<FlowChoice[]>([]);
  const [more, setMore] = useState(false);
  const [selection, setSelection] = useState<Selection>(turn.status === 'completed' ? 'both' : 'question');
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [run, setRun] = useState('');
  useEffect(() => {
    let active = true;
    request<{ rows: FlowChoice[]; hasMore: boolean }>(ws, undefined, { view: 'flows' })
      .then((data) => {
        if (active) {
          setFlows(data.rows);
          setMore(data.hasMore);
          setSelected(data.rows[0] ? keyOf(data.rows[0]) : '');
          setError('');
        }
      })
      .catch((e) => {
        if (active) setError(e.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [ws, retry]);
  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作未完成。');
    } finally {
      setBusy(false);
    }
  }
  return (
    <fieldset disabled={busy} className="mt-3 space-y-3 rounded-lg border bg-background p-4 text-sm">
      <legend className="px-1 font-semibold">转入工作流</legend>
      {loading ? (
        <p role="status" className={muted}>
          正在读取流程版本…
        </p>
      ) : !flows.length && !error ? (
        <p>
          此空间暂无已发布的流程。{' '}
          <Link
            className="text-primary underline"
            href={'/workbench/flows?' + new URLSearchParams({ workspace_id: ws })}
          >
            前往流程设计
          </Link>
        </p>
      ) : null}
      {flows.length > 0 && (
        <>
          <label className="block">
            输入内容
            <select
              className={field}
              value={selection}
              onChange={(e) => {
                setSelection(e.target.value as Selection);
                setRun('');
              }}
            >
              {Object.entries(selections)
                .filter(([k]) => k === 'question' || turn.status === 'completed')
                .map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
            </select>
          </label>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted p-3">
            {chosenText(turn, selection)}
          </pre>
          <label className="block">
            目标流程版本
            <select
              className={field}
              value={selected}
              onChange={(e) => {
                setSelected(e.target.value);
                setRun('');
              }}
            >
              {flows.map((f) => (
                <option key={keyOf(f)} value={keyOf(f)}>
                  {f.name} · v{f.version}
                </option>
              ))}
            </select>
          </label>
          {more && (
            <button
              className={button}
              onClick={() =>
                act(async () => {
                  const next = await request<{ rows: FlowChoice[]; hasMore: boolean }>(ws, undefined, {
                    view: 'flows',
                    offset: String(flows.length),
                  });
                  setFlows((f) => [...f, ...next.rows]);
                  setMore(next.hasMore);
                })
              }
            >
              更多流程版本
            </button>
          )}
          <p className={muted}>
            {ws.startsWith('account:')
              ? '所选内容将保存到流程运行记录。'
              : '所选内容将保存到共享流程记录，拥有该空间阅读权限的成员可以查看。'}
          </p>
          {run ? (
            <Link
              className={button}
              href={'/workbench/flows?' + new URLSearchParams({ workspace_id: ws, run_id: run })}
            >
              查看流程运行
            </Link>
          ) : (
            <button
              className={primary}
              onClick={() =>
                act(async () => {
                  const flow = flows.find((f) => keyOf(f) === selected);
                  if (!flow) return;
                  const result = await request<{ id: string }>(ws, {
                    action: 'convert',
                    chat_id: chatId,
                    turn_id: turn.id,
                    selection,
                    flow_id: flow.id,
                    version: flow.version,
                  });
                  setRun(result.id);
                })
              }
            >
              确认并启动流程
            </button>
          )}
        </>
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {error}{' '}
          {!flows.length && (
            <button
              className={button}
              onClick={() => {
                setLoading(true);
                setRetry((n) => n + 1);
              }}
            >
              重新读取
            </button>
          )}
        </p>
      )}
    </fieldset>
  );
}
