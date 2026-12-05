'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  chatHandoffHref,
  pinHref,
  type Choices,
  type PinKeyWithTitle,
} from '@/lib/workbench/chat/handoffs/contracts';
import { button, field, muted, panel } from '../view';

async function post(ws: string, command: object) {
  const r = await fetch('/api/workbench/chat/handoffs?' + new URLSearchParams({ workspace_id: ws }), {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'content-type': 'application/json', 'x-shopgate-request': 'same-origin' },
    body: JSON.stringify(command),
  });
  const data = await r.json();
  if (!r.ok) throw Error(data.message ?? '交接操作未完成。');
  return data;
}
export function HandoffAction({
  workspaceId,
  id,
  action,
}: {
  workspaceId: string;
  id: string;
  action: 'accept' | 'revoke';
}) {
  const router = useRouter(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  async function submit() {
    setBusy(true);
    setError('');
    try {
      const data = await post(workspaceId, { action, id });
      if (action === 'accept')
        router.push(
          '/workbench/chat?' + new URLSearchParams({ workspace_id: workspaceId, chat_id: data.chatId }),
        );
      else router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作未完成。');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-2">
      {action === 'accept' && (
        <p className={muted}>确认后会将上述交接内容保存到你的新私聊，以你的身份运行下一步并计入你的用量。</p>
      )}
      <button disabled={busy} className={button} onClick={submit}>
        {action === 'accept' ? '确认并开始我的接续对话' : '撤回待确认交接'}
      </button>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
const keyOf = (p: PinKeyWithTitle) => [p.kind, p.id, p.version].join('/');
export function SendForm({
  workspaceId,
  chatId,
  choices,
  materialsPage,
}: {
  workspaceId: string;
  chatId: string;
  choices: Choices;
  materialsPage: number;
}) {
  const router = useRouter(),
    request = useRef<{ hash: string; id: string } | null>(null);
  const [recipient, setRecipient] = useState(''),
    [goal, setGoal] = useState(choices.goal.slice(0, 350)),
    [nextStep, setNext] = useState(''),
    [acceptance, setAcceptance] = useState(choices.acceptance.slice(0, 350)),
    [days, setDays] = useState(3);
  const [items, setItems] = useState(choices.pins),
    [page, setPage] = useState(materialsPage),
    [selected, setSelected] = useState<PinKeyWithTitle[]>([]);
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  async function browse(n: number) {
    setBusy(true);
    setError('');
    try {
      const q = new URLSearchParams({
        workspace_id: workspaceId,
        view: 'choices',
        chat_id: chatId,
        offset: String((n - 1) * 20),
      });
      const response = await fetch('/api/workbench/chat/handoffs?' + q, { cache: 'no-store' }),
        data = await response.json();
      if (!response.ok) throw Error(data.message);
      setItems(data.pins);
      setPage(n);
    } catch (e) {
      setError(e instanceof Error ? e.message : '读取失败。');
    } finally {
      setBusy(false);
    }
  }
  async function submit() {
    setBusy(true);
    setError('');
    try {
      const data = {
        action: 'send',
        chatId,
        recipientId: recipient,
        goal,
        nextStep,
        acceptance,
        days,
        evidenceHash: choices.evidenceHash,
        pins: selected.map(({ kind, id, version }) => ({ kind, id, version })),
      };
      const hash = JSON.stringify(data);
      const attempt = request.current?.hash === hash ? request.current : { hash, id: crypto.randomUUID() };
      request.current = attempt;
      const sent = await post(workspaceId, { ...data, id: attempt.id });
      router.push(chatHandoffHref(workspaceId, sent.id));
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : '发送失败。');
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className={panel}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <fieldset disabled={busy} className="space-y-3">
        <legend className="font-semibold">发送交接</legend>
        <label className="block text-sm">
          接收成员编号
          <input
            list="handoff-members"
            required
            className={field}
            maxLength={191}
            value={recipient}
            onChange={(e) => setRecipient(e.target.value)}
          />
        </label>
        <datalist id="handoff-members">
          {choices.members.map((m) => (
            <option value={m.id} key={m.id}>
              {m.name}
            </option>
          ))}
        </datalist>
        <label className="block text-sm">
          目标
          <textarea
            required
            className={field}
            maxLength={350}
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
          />
        </label>
        <label className="block text-sm">
          下一步
          <textarea
            required
            className={field}
            maxLength={500}
            value={nextStep}
            onChange={(e) => setNext(e.target.value)}
          />
        </label>
        <label className="block text-sm">
          验收条件
          <textarea
            required
            className={field}
            maxLength={350}
            value={acceptance}
            onChange={(e) => setAcceptance(e.target.value)}
          />
        </label>
        <h3 className="text-sm font-semibold">将发送的近两轮证据</h3>
        {choices.evidence.map((e) => (
          <blockquote className="border-l-2 pl-3 text-sm" key={e.seq}>
            <strong>第 {e.seq} 轮</strong>
            <p>{e.question}</p>
            <p>{e.answer}</p>
          </blockquote>
        ))}
        {!choices.evidence.length && <p className={muted}>当前没有已完成的问答。</p>}
        <h3 className="text-sm font-semibold">成果固定版本（最多三项）</h3>
        {items.map((p) => {
          const key = keyOf(p),
            checked = selected.some((i) => keyOf(i) === key);
          return (
            <div key={key} className="flex items-center gap-2 text-sm">
              <label>
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={!checked && selected.length === 3}
                  onChange={() =>
                    setSelected(checked ? selected.filter((i) => keyOf(i) !== key) : [...selected, p])
                  }
                />{' '}
                {p.title} · v{p.version}
              </label>
              <a
                className="text-primary underline"
                target="_blank"
                rel="noreferrer"
                href={pinHref(workspaceId, p)}
              >
                查看
              </a>
            </div>
          );
        })}
        <nav className="flex gap-3 text-sm">
          {page > 1 && (
            <button type="button" onClick={() => void browse(page - 1)}>
              上一页成果
            </button>
          )}
          {items.length >= 20 && (
            <button type="button" onClick={() => void browse(page + 1)}>
              下一页成果
            </button>
          )}
        </nav>
        {selected.length > 0 && (
          <p className={muted}>已选 {selected.map((p) => p.title + ' v' + p.version).join('、')}</p>
        )}
        <label className="block text-sm">
          等待接收期限{' '}
          <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
            {[1, 3, 7].map((n) => (
              <option key={n} value={n}>
                {n} 天
              </option>
            ))}
          </select>
        </label>
        <p className={muted}>
          接收人只会看到上面的交接材料。接收前可撤回，接收后已导入的摘录将留在对方的私聊。
        </p>
        <button type="submit" className={button}>
          发送给所选成员
        </button>
        {error && (
          <div role="alert">
            {error}{' '}
            <button type="button" className={button} onClick={() => router.refresh()}>
              刷新预览
            </button>
          </div>
        )}
      </fieldset>
    </form>
  );
}
