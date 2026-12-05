'use client';

import Link from 'next/link';
import { useRef, useState, type FormEvent } from 'react';
import type { ChannelDashboard, ChannelPage, Command, Provider } from '@/lib/workbench/inbound/contracts';

const providerNames = { feishu: '飞书', wxwork: '企业微信' };
const states: Record<string, string> = {
  received: '等待进入对话',
  waiting: '等待回答或投递',
  sent: '平台已确认收取',
  unknown: '投递待核对',
  failed: '处理失败',
  stopped: '已停止',
};
const card = 'space-y-4 rounded-xl border bg-card p-5';
const field = 'mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm';
const button =
  'rounded-md border bg-background px-3 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50';
const primary =
  'rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50';

function SecretFields({ provider }: { provider: Provider }) {
  return (
    <>
      <label>
        {provider === 'feishu' ? 'Verification Token' : 'Token'}
        <input
          className={field}
          type="password"
          name="token"
          required
          autoComplete="new-password"
          maxLength={256}
        />
      </label>
      <label>
        {provider === 'feishu' ? 'Encrypt Key' : 'EncodingAESKey'}
        <input
          className={field}
          type="password"
          name="encryptKey"
          required
          autoComplete="new-password"
          maxLength={256}
        />
      </label>
    </>
  );
}
const val = (form: FormData, name: string) => String(form.get(name) ?? '');
function formatTime(value: Date | string) {
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Shanghai',
  }).format(new Date(value));
}

export function ChannelsPanel({ initial }: { initial: ChannelDashboard }) {
  const [data, setData] = useState(initial);
  const [provider, setProvider] = useState<Provider>('feishu');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const query = new URLSearchParams({ workspace_id: data.workspaceId }).toString();
  function pageQuery(page: ChannelPage) {
    return new URLSearchParams({ workspace_id: data.workspaceId, ...page }).toString();
  }
  const api = '/api/workbench/inbound?' + pageQuery(data.page);
  function pageLink(key: 'notice_before' | 'recent_before', value: string | null) {
    const page = { ...data.page };
    if (key === 'notice_before') delete page.notice_id;
    if (value) page[key] = value;
    else delete page[key];
    return (
      '/workbench/channels?' +
      pageQuery(page) +
      (key === 'notice_before' ? '#channel-notices' : '#channel-history')
    );
  }
  function pagination(key: 'notice_before' | 'recent_before', next: string | null) {
    const older = Boolean(data.page[key] || (key === 'notice_before' && data.page.notice_id));
    if (!next && !older) return null;
    return (
      <nav className="flex gap-3" aria-label={key === 'notice_before' ? '通知翻页' : '消息翻页'}>
        {older && (
          <Link className={button} href={pageLink(key, null)}>
            返回最新
          </Link>
        )}
        {next && (
          <Link className={button} href={pageLink(key, next)}>
            查看更早记录
          </Link>
        )}
      </nav>
    );
  }

  async function update(command?: Command, form?: HTMLFormElement) {
    if (pending.current) return;
    pending.current = true;
    setNotice('');
    setBusy(true);
    let saved = false;
    try {
      if (command) {
        const res = await fetch(api, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-shopgate-request': 'same-origin' },
          credentials: 'same-origin',
          body: JSON.stringify(command),
        });
        const result = await res.json();
        if (!res.ok || !result.success) throw new Error(result.message ?? '保存失败。');
        saved = true;
        form?.reset();
      }
      const res = await fetch(api, { cache: 'no-store', credentials: 'same-origin' });
      const result = await res.json();
      if (!res.ok || !result.success) throw new Error(result.message ?? '刷新失败。');
      setData(result.data);
      setNotice(saved ? '已保存。' : '状态已刷新。');
    } catch (error) {
      setNotice(
        (saved ? '已保存，刷新失败。' : '') + (error instanceof Error ? error.message : '请求未完成。'),
      );
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>, makeCommand: (values: FormData) => Command) {
    event.preventDefault();
    const form = event.currentTarget;
    void update(makeCommand(new FormData(form)), form);
  }

  async function copyCallback(id: string) {
    const url = new URL('/api/workbench/inbound/callback/' + id, window.location.origin).href;
    try {
      await navigator.clipboard.writeText(url);
      setNotice('已复制回调地址。');
    } catch {
      setNotice('回调地址 ' + url);
    }
  }

  return (
    <main className="mx-auto max-w-5xl space-y-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">消息渠道</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            把已授权的来源接入成员自己的工作台对话，回答由原应用回复到原会话。
          </p>
        </div>
        <div className="flex gap-2">
          <Link className={button} href={'/workbench/connections?' + query}>
            管理独立出站连接
          </Link>
          <button className={button} disabled={busy} onClick={() => void update()}>
            刷新状态
          </button>
        </div>
      </header>
      {notice && (
        <p role="status" className="break-all rounded-md bg-muted p-3 text-sm">
          {notice}
        </p>
      )}
      {data.channels.length > 0 && (
        <nav className="flex flex-wrap items-center gap-3 text-sm" aria-label="按渠道查看通知和消息">
          <span>通知与记录</span>
          <Link
            className={button}
            aria-current={!data.page.channel_id ? 'page' : undefined}
            href={'/workbench/channels?' + query}
          >
            全部渠道
          </Link>
          {data.channels.map((c) => (
            <Link
              key={c.id}
              className={button}
              aria-current={data.page.channel_id === c.id ? 'page' : undefined}
              href={'/workbench/channels?' + pageQuery({ channel_id: c.id })}
            >
              {c.appId}
            </Link>
          ))}
        </nav>
      )}
      {data.manager && (data.notices.length > 0 || data.page.notice_before || data.page.notice_id) && (
        <section id="channel-notices" aria-label="管理员通知" className={card}>
          <h2 className="font-semibold">管理员通知</h2>
          <ul className="divide-y text-sm">
            {data.notices.map((n) => (
              <li
                key={n.id}
                id={'channel-notice-' + n.id}
                className="flex flex-wrap items-center justify-between gap-2 py-2"
              >
                <span>{n.text}</span>
                {n.messageId && (
                  <button
                    className={button}
                    disabled={busy}
                    onClick={() => void update({ action: 'acknowledge', messageId: n.messageId! })}
                  >
                    标记已阅
                  </button>
                )}
              </li>
            ))}
          </ul>
          {data.page.notice_id && !data.notices.some((n) => n.id === data.page.notice_id) ? (
            <p>这条通知已处理或不在当前视图中。</p>
          ) : (
            !data.notices.length && <p>本页通知均已处理。</p>
          )}
          {pagination('notice_before', data.nextNotice)}
        </section>
      )}
      {data.manager && (
        <details className={card} open={data.channels.length === 0}>
          <summary className="cursor-pointer font-semibold">登记应用</summary>
          <form
            onSubmit={(e) =>
              submit(e, (f) => ({
                action: 'register',
                provider,
                appSecret: val(f, 'appSecret') || undefined,
                tenantId: val(f, 'tenantId'),
                appId: val(f, 'appId'),
                token: val(f, 'token'),
                encryptKey: val(f, 'encryptKey'),
              }))
            }
          >
            <fieldset disabled={busy} className="grid gap-3 text-sm sm:grid-cols-2">
              <label className="sm:col-span-2">
                平台
                <select
                  className={field}
                  value={provider}
                  onChange={(e) => setProvider(e.target.value as Provider)}
                >
                  <option value="feishu">飞书自建应用</option>
                  <option value="wxwork">企业微信自建应用</option>
                </select>
              </label>
              <label>
                {provider === 'feishu' ? '租户 Tenant Key' : '企业 CorpID'}
                <input className={field} name="tenantId" required maxLength={191} />
              </label>
              <label>
                {provider === 'feishu' ? '应用 App ID' : '应用 AgentID'}
                <input className={field} name="appId" required maxLength={191} />
              </label>
              <SecretFields provider={provider} />
              <label>
                原应用 Secret（可稍后配置）
                <input
                  className={field}
                  type="password"
                  name="appSecret"
                  maxLength={256}
                  autoComplete="new-password"
                />
              </label>
              <div>
                <button className={primary}>保存并生成回调地址</button>
              </div>
            </fieldset>
          </form>
        </details>
      )}
      {!data.channels.length && (
        <p className="text-sm text-muted-foreground">
          {data.manager ? '当前空间尚未登记入站应用。' : '当前空间还没有分配给你的渠道。'}
        </p>
      )}
      {data.channels.map((c) => {
        const feishu = c.provider === 'feishu';
        const routes = data.routes.filter((r) => r.channelId === c.id);

        return (
          <section className={card} key={c.id} aria-label={providerNames[c.provider] + ' ' + c.appId}>
            <header className="flex flex-wrap justify-between gap-3">
              <div>
                <h2 className="font-semibold">
                  {providerNames[c.provider]} · {c.appId}
                </h2>
                <p className="text-sm text-muted-foreground">
                  {c.tenantId} · {c.enabled ? '已启用' : '已停用'} ·{' '}
                  {c.verifiedAt ? '上次回调验证 ' + formatTime(c.verifiedAt) : '等待平台验证回调'} ·{' '}
                  {c.replyConfigured ? '已配置回信凭据' : '原生回信未就绪：缺少应用 Secret'}
                </p>
              </div>
              {data.manager && (
                <button
                  className={button}
                  disabled={busy}
                  onClick={() => void update({ action: 'toggle', channelId: c.id, enabled: !c.enabled })}
                >
                  {c.enabled ? '停用渠道' : '启用渠道'}
                </button>
              )}
            </header>
            {data.manager && (
              <>
                <p className="text-sm">
                  {feishu
                    ? '在飞书开放平台选择将事件发送至开发者服务器，启用 Encrypt Key，订阅 im.message.receive_v1，启用机器人并授权发送消息（im:message:send_as_bot）。'
                    : '在企业微信自建应用的「接收消息」中设置回调地址、Token 与 EncodingAESKey，将发送人纳入应用可见范围，按平台要求配置企业可信 IP。'}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <code className="break-all text-xs">/api/workbench/inbound/callback/{c.id}</code>
                  <button className={button} onClick={() => void copyCallback(c.id)}>
                    复制完整地址
                  </button>
                </div>
                <details>
                  <summary className="cursor-pointer text-sm">更换验证密钥</summary>
                  <form
                    className="mt-3"
                    onSubmit={(e) =>
                      submit(e, (f) => ({
                        action: 'rotate',
                        channelId: c.id,
                        token: val(f, 'token'),
                        encryptKey: val(f, 'encryptKey'),
                      }))
                    }
                  >
                    <fieldset disabled={busy} className="grid gap-3 text-sm sm:grid-cols-2">
                      <SecretFields provider={c.provider} />
                      <div>
                        <button className={button}>保存新密钥</button>
                      </div>
                    </fieldset>
                  </form>
                </details>
                <details open={!c.replyConfigured}>
                  <summary className="cursor-pointer text-sm">原应用回信凭据</summary>
                  <form
                    onSubmit={(e) =>
                      submit(e, (f) => ({
                        action: 'reply_credentials',
                        channelId: c.id,
                        appSecret: val(f, 'appSecret'),
                      }))
                    }
                  >
                    <fieldset disabled={busy} className="mt-3 space-y-2 text-sm">
                      <label>
                        {feishu ? '飞书自建应用 App Secret' : '该 AgentID 对应的应用 Secret'}
                        <input
                          className={field}
                          name="appSecret"
                          type="password"
                          required
                          maxLength={256}
                          autoComplete="new-password"
                        />
                      </label>
                      <button className={button}>保存回信凭据</button>
                      {c.replyConfigured && (
                        <button
                          type="button"
                          className={button}
                          onClick={() =>
                            void update({ action: 'reply_credentials', channelId: c.id, appSecret: null })
                          }
                        >
                          移除凭据并停止待处理回信
                        </button>
                      )}
                    </fieldset>
                  </form>
                </details>
                {c.enabled && (
                  <details open={!routes.length}>
                    <summary className="cursor-pointer text-sm font-semibold">分配渠道成员</summary>
                    <form
                      className="mt-3"
                      onSubmit={(e) =>
                        submit(e, (f) => ({
                          action: 'invite',
                          channelId: c.id,
                          actorId: val(f, 'actorId'),
                          senderId: val(f, 'senderId'),
                          roomId: val(f, feishu ? 'roomId' : 'senderId'),
                        }))
                      }
                    >
                      <fieldset disabled={busy} className="grid gap-3 text-sm sm:grid-cols-2">
                        <label>
                          {feishu ? '发送人 Open ID' : '发送人 UserID'}
                          <input className={field} name="senderId" required maxLength={191} />
                        </label>
                        {feishu && (
                          <label>
                            来源会话 Chat ID
                            <input className={field} name="roomId" required maxLength={191} />
                          </label>
                        )}
                        <label>
                          Shop Gate 成员
                          <select className={field} name="actorId" required defaultValue="">
                            <option value="" disabled>
                              选择工作空间成员
                            </option>
                            {data.members.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.name} · {m.id}
                              </option>
                            ))}
                          </select>
                        </label>
                        <div>
                          <button className={button}>邀请成员绑定对话</button>
                        </div>
                      </fieldset>
                    </form>
                  </details>
                )}
              </>
            )}
            {routes.map((r) => (
              <article key={r.id} className="space-y-2 border-t pt-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="break-all">
                    <strong>{r.senderId}</strong> · {feishu ? '会话 ' + r.roomId : '应用单聊'} →{' '}
                    {r.destination}
                  </p>
                  <button
                    className={button}
                    disabled={busy}
                    onClick={() => void update({ action: 'revoke', routeId: r.id })}
                  >
                    撤销绑定
                  </button>
                </div>
                <p className="text-muted-foreground">
                  {data.members.find((m) => m.id === r.actorId)?.name ?? r.actorId} ·{' '}
                  {r.state === 'active' ? '已绑定对话' : '等待成员选择对话'}
                </p>
                {r.chatId && (
                  <Link
                    className="text-primary underline"
                    href={'/workbench/chat?' + query + '&chat_id=' + encodeURIComponent(r.chatId)}
                  >
                    打开已绑定对话
                  </Link>
                )}
                {r.state === 'invited' &&
                  r.actorId === data.actorId &&
                  c.enabled &&
                  c.replyConfigured &&
                  (data.chats.length ? (
                    <form
                      onSubmit={(e) =>
                        submit(e, (f) => ({ action: 'activate', routeId: r.id, chatId: val(f, 'chatId') }))
                      }
                    >
                      <fieldset disabled={busy} className="space-y-2">
                        <label>
                          我的已有对话
                          <select className={field} name="chatId" required defaultValue="">
                            <option value="" disabled>
                              选择对话
                            </option>
                            {data.chats.map((chat) => (
                              <option value={chat.id} key={chat.id}>
                                {chat.title}
                              </option>
                            ))}
                          </select>
                        </label>
                        <p>
                          授权后，此来源可使用你的对话上下文和运行配额。回答由 {c.appId} 回复到「
                          {r.destination}
                          」，使用你的交付配额。
                        </p>
                        <button className={primary}>授权并绑定此对话</button>
                      </fieldset>
                    </form>
                  ) : (
                    <Link className="text-primary underline" href={'/workbench/chat?' + query}>
                      先创建一段工作台对话
                    </Link>
                  ))}
              </article>
            ))}
          </section>
        );
      })}
      <section id="channel-history" className={card}>
        <h2 className="font-semibold">最近入站消息</h2>
        {data.recent.length ? (
          <ul className="divide-y text-sm">
            {data.recent.map((row) => (
              <li key={row.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2">
                <time className="text-muted-foreground">{formatTime(row.createdAt)}</time>
                <span>{data.routes.find((r) => r.id === row.routeId)?.senderId ?? '已撤销绑定'}</span>
                <strong>{states[row.status] ?? row.status}</strong>
                {row.detail && <span>{row.detail}</span>}
                <span className="w-full break-all text-xs text-muted-foreground">
                  原消息 {row.nativeMessageId}
                  {row.receipt && ' · 原生回执 ' + row.receipt}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">还没有通过验证和成员授权的消息。</p>
        )}
        {pagination('recent_before', data.nextRecent)}
      </section>
    </main>
  );
}
