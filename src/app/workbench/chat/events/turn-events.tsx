'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { stageLabels } from '@/lib/workbench/agents/contracts';
import { openTurn, type Turn } from '@/lib/workbench/chat/contracts';
import type { Card, Decision, Entry, Source } from '@/lib/workbench/chat/events/contracts';
import { ImagePlanLinks } from '../../agents/image-plan-links';
import { button, chatHref, field } from '../view';

import { useTurnFeed } from './use-turn-feed';
type Mutation = (d: Decision) => Promise<void>;
function AnswerCard({
  card,
  id,
  submit,
  disabled,
}: {
  card: Card;
  id: string;
  submit: Mutation;
  disabled: boolean;
}) {
  return (
    <form
      className="mt-3 space-y-2 rounded-lg border bg-background p-3 text-sm"
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        void submit({
          action: 'reply',
          cardId: id,
          values: card.fields.map((_, i) => String(form.get(String(i)) ?? '')),
        });
      }}
    >
      <p className="font-semibold">{card.question}</p>
      <fieldset className="space-y-2" disabled={disabled}>
        {card.fields.map((f, i) => (
          <label key={i} className="block">
            {f.label}
            {f.options ? (
              <select className={field} name={String(i)} required defaultValue="">
                <option value="" disabled>
                  请选择
                </option>
                {f.options.map((v) => (
                  <option key={v}>{v}</option>
                ))}
              </select>
            ) : (
              <input className={field} name={String(i)} maxLength={400} required />
            )}
          </label>
        ))}
        <button className={button}>提交并接续本轮</button>
      </fieldset>
    </form>
  );
}

function describe(e: Entry['payload']) {
  switch (e.type) {
    case 'skills_loaded':
      return e.skills.length ? (
        <ul className="space-y-1">
          {e.skills.map((skill) => (
            <li key={skill.id} className="break-all">
              {skill.skillId} · v{skill.versionLabel} · {skill.id} · SHA-256 {skill.digest}
            </li>
          ))}
        </ul>
      ) : '本次执行未装载技能';
    case 'model':
      return (
        stageLabels[e.stage] +
        ' · ' +
        e.model +
        ' · 第 ' +
        e.turn +
        ' 次调用，第 ' +
        e.attempt +
        ' 次尝试' +
        (e.imageInput === 'thumbnails' ? ' · 本次模型输入含获准缩略图' :
          e.imageInput === 'text_route' ? ' · 此模型仅接收图片参考信息' :
          e.imageInput === 'cost_limit' ? ' · 金额限额运行仅接收图片参考信息' : '') +
        (e.connection ? ' · 连接 ' + e.connection.connectionId + ' r' + e.connection.revision : '')
      );
    case 'context_compacted':
      return [
        stageLabels[e.stage] + ' · 第 ' + e.turn + ' 次调用 · 上下文压缩',
        '预计输入 ' +
          e.originalInputTokens +
          ' → ' +
          e.preparedInputTokens +
          ' Token（预算 ' +
          e.inputBudgetTokens +
          '）',
        '移除推理消息 ' + e.removedReasoningMessages + ' 条',
        '摘要化工具结果 ' + e.summarizedToolResults + ' 项',
        '丢弃消息组 ' + e.droppedGroups + ' 组',
      ].join(' · ');
    case 'usage':
      return (
        (e.reportedModel ?? e.model) +
        ' · 本次调用累计 ' +
        e.tokens +
        ' Token' +
        (e.inputTokens === undefined ? '' : ' · 输入 ' + e.inputTokens + ' / 输出 ' + e.outputTokens) +
        (e.cachedInputTokens === undefined ? '' : ' / 缓存命中 ' + e.cachedInputTokens)
      );
    case 'tool':
      return e.name + (e.success ? ' · 已完成' : ' · 失败');
    case 'clarification':
      return '等待澄清 · ' + e.card.question;
    case 'reply':
      return '已填写 · ' + e.values.join(' / ');
    case 'redo':
      return '退回第 ' + e.originalSeq + ' 轮 · ' + e.reason;
    case 'text':
      return e.text;
    case 'thought':
      return e.text;
    case 'outcome':
      return '答复 SHA-256 · ' + e.sha256;
  }
}

export function TurnEvents({
  ws,
  actorId,
  chatId,
  turn,
  canRun,
}: {
  ws: string;
  actorId: string;
  chatId: string;
  turn: Turn;
  canRun: boolean;
}) {
  const router = useRouter();
  const [roundKey, setRoundKey] = useState(0);
  const [thinking, setThinking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [reason, setReason] = useState('');
  const [verified, setVerified] = useState('');
  const redo = useRef({ reason: '', id: '' });
  const lock = useRef(false);
  const endpoint =
    '/api/workbench/chat/events?' +
    new URLSearchParams({ workspace_id: ws, chat_id: chatId, turn_id: turn.id });
  const { entries, state, setState, reconnecting } = useTurnFeed(endpoint, turn.status, roundKey, setError);
  const preference = 'shopgate:chat-plan:' + ws + '/' + actorId + '/' + chatId;
  useEffect(() => {
    const sync = () => {
      try {
        setThinking(localStorage.getItem(preference) === '1');
      } catch {
        /* Storage is optional. */
      }
    };
    sync();
    window.addEventListener('storage', sync);
    window.addEventListener('shopgate-chat-thinking', sync);
    return () => {
      window.removeEventListener('storage', sync);
      window.removeEventListener('shopgate-chat-thinking', sync);
    };
  }, [preference]);
  const outcome = entries.findLast((e) => e.payload.type === 'outcome')?.payload;
  const digest = outcome?.type === 'outcome' ? outcome.sha256 : undefined;
  useEffect(() => {
    let live = true;
    if (digest && turn.answer && globalThis.crypto?.subtle) {
      void crypto.subtle
        .digest('SHA-256', new TextEncoder().encode(turn.answer))
        .then((raw) => {
          const hex = Array.from(new Uint8Array(raw), (b) => b.toString(16).padStart(2, '0')).join('');
          if (live) setVerified(hex === digest ? '答复摘要已匹配' : '答复摘要不匹配');
        })
        .catch(() => undefined);
    }
    return () => {
      live = false;
    };
  }, [digest, turn.answer]);
  async function submit(d: Decision) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-shopgate-request': 'same-origin' },
        body: JSON.stringify(d),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || '操作未完成。');
      if (d.action === 'reply') setState((prev) => prev && { ...prev, waiting: false });
      else {
        setReason('');
        redo.current = { reason: '', id: '' };
        router.push(chatHref(ws, { chat_id: chatId }));
      }
      setRoundKey((n) => n + 1);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作未完成。');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  const cardEntry = entries.findLast((e) => e.payload.type === 'clarification');
  const card = cardEntry?.payload.type === 'clarification' && cardEntry.payload.card;
  const latest = entries.findLast((e) => e.payload.type === 'model');
  const draft =
    latest &&
    entries
      .filter(
        (e) => e.round === latest.round && BigInt(e.id) > BigInt(latest.id) && e.payload.type === 'text',
      )
      .map((e) => (e.payload.type === 'text' ? e.payload.text : ''))
      .join('');
  const thoughts: { key: string; stage: keyof typeof stageLabels; text: string }[] = [];
  for (const e of entries)
    if (e.payload.type === 'thought') {
      const key = [e.round, e.payload.stage, e.payload.turn].join('/');
      const last = thoughts.at(-1);
      if (last?.key === key) last.text += e.payload.text;
      else thoughts.push({ key, stage: e.payload.stage, text: e.payload.text });
    }
  const sources = new Map<string, Source>();
  for (const { payload } of entries)
    if (payload.type === 'tool') for (const s of payload.sources) sources.set(s.reference, s);
  return (
    <div className="mt-2 space-y-2 text-sm">
      {!turn.answer && !state?.waiting && draft && (
        <div>
          <small>{openTurn(turn.status) ? '正在生成' : '中止前的输出'}</small>
          <p className="whitespace-pre-wrap break-words">{draft}</p>
        </div>
      )}
      {openTurn(turn.status) && reconnecting && <p role="status">正在从上次位置重新连接…</p>}
      {turn.answer && !Array.from(sources.values()).some((s) => s.href?.startsWith('/workbench/images?')) && (
        <ImagePlanLinks workspaceId={ws} text={turn.answer} />
      )}
      {sources.size > 0 && (
        <details open>
          <summary>引用与方案（{sources.size}）</summary>
          <ul className="mt-2 space-y-2">
            {[...sources].map(([ref, s]) => (
              <li key={ref} className="break-words">
                {s.href ? (
                  <a className="text-primary underline" href={s.href} target="_blank" rel="noreferrer">
                    {s.title}
                  </a>
                ) : (
                  s.title
                )}
                <p className="text-xs text-muted-foreground">{ref}</p>
                {s.excerpt && <blockquote>{s.excerpt}</blockquote>}
                {s.sha256 && (
                  <small className="break-all">
                    {s.digestOf === 'content' ? '原文' : '摘录'} SHA-256 · {s.sha256}
                  </small>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
      {state?.waiting && card && cardEntry && (
        <AnswerCard
          key={cardEntry.id}
          id={cardEntry.id}
          card={card}
          disabled={!canRun || busy}
          submit={submit}
        />
      )}
      {latest && (
        <div>
          <label className="my-2 flex items-center gap-2">
            <input
              type="checkbox"
              checked={thinking}
              onChange={(e) => {
                setThinking(e.target.checked);
                try {
                  localStorage.setItem(preference, e.target.checked ? '1' : '0');
                  window.dispatchEvent(new Event('shopgate-chat-thinking'));
                } catch {
                  /* Storage is optional. */
                }
              }}
            />
            显示公开计划与思考摘要
          </label>
          {thinking &&
            (thoughts.length ? (
              thoughts.map((t) => (
                <div key={t.key} className="mb-1 rounded border p-2">
                  <strong>{stageLabels[t.stage]}</strong>
                  <p className="whitespace-pre-wrap">{t.text}</p>
                </div>
              ))
            ) : (
              <p className="text-xs text-muted-foreground">当前阶段尚无公开摘要。</p>
            ))}
        </div>
      )}
      {(entries.length > 0 || state) && (
        <details>
          <summary>信息 · 核对执行回放{state && ' · 助手 v' + state.version}</summary>
          {state && !state.more && !openTurn(turn.status) && !entries.some((e) => e.payload.type === 'skills_loaded') && (
            <p className="text-xs text-muted-foreground">实际装载技能：无历史记录</p>
          )}
          <ol className="space-y-1 text-xs">
            {entries
              .filter((e) => e.payload.type !== 'thought')
              .map((e) => (
                <li key={e.id} className="break-words">
                  <time dateTime={e.at}>
                    {new Date(e.at).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai' })}
                  </time>
                  {' · #' + e.id + ' · '}
                  {e.payload.type === 'skills_loaded' &&
                    (e.round ? '第 ' + e.round + ' 次澄清续跑' : '首次执行') + ' · 实际装载技能 · '}
                  {describe(e.payload)}
                  {e.payload.type === 'tool' &&
                    e.payload.sources.map((s) => (
                      <p key={s.reference} className="break-all">
                        {s.title} · {s.reference}
                        {s.sha256 && ' · ' + s.sha256}
                      </p>
                    ))}
                </li>
              ))}
          </ol>
          {verified && <p role="status">{verified}</p>}
        </details>
      )}
      {!openTurn(turn.status) && canRun && (
        <details>
          <summary>退回重做</summary>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!reason.trim()) return;
              if (redo.current.reason !== reason) redo.current = { reason, id: crypto.randomUUID() };
              void submit({ action: 'redo', reason, requestId: redo.current.id });
            }}
          >
            <label>
              需要修改的内容
              <textarea
                className={field}
                required
                maxLength={800}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
            </label>
            <button className={button} disabled={busy || !reason.trim()}>
              以原材料和版本重新执行
            </button>
          </form>
        </details>
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {error}{' '}
          <button
            type="button"
            onClick={() => {
              setError('');
              setRoundKey((n) => n + 1);
            }}
          >
            重试读取
          </button>
        </p>
      )}
    </div>
  );
}
