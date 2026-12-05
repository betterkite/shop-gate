'use client';
import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
const field = 'rounded-md border bg-background px-3 py-2 text-sm';
const sample = {
  store: '华东店',
  site: '美国',
  day: '2026-11-29',
  source: '店铺后台导出的完整日报',
  products: [{ spu: 'SG-1001', name: '随行水杯', impressions: 1400, clicks: 120, orders: 12, units: 15 }],
};
export function ImportReport({
  workspace,
  teamName,
  connections,
}: {
  workspace: string;
  teamName: string | null;
  connections: { id: string; name: string }[];
}) {
  const router = useRouter(),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState('');
  const destination = teamName === null ? '你的个人空间' : '团队空间「' + teamName + '」';
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pending.current?.abort(), []);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (pending.current) return;
    const form = new FormData(e.currentTarget);
    const controller = new AbortController();
    pending.current = controller;
    setMessage('');
    setBusy(true);
    try {
      const revision = Number(form.get('revision'));
      const selected = form.get('file');
      let payload;
      if (selected instanceof File) {
        if (!selected.size || selected.size > 8 * 1024 * 1024) throw Error('请选择 8 MiB 以内的日报文件。');
        payload = { action: 'import', revision, file: JSON.parse(await selected.text()) };
      } else
        payload = {
          action: 'fetch',
          revision,
          store: form.get('store'),
          site: form.get('site'),
          day: form.get('day'),
          connection: form.get('connection'),
          requestId: crypto.randomUUID(),
        };
      const r = await fetch(
        '/api/workbench/marketplace?' + new URLSearchParams({ workspace_id: workspace }),
        {
          method: 'POST',
          signal: controller.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
      );
      const result = await r.json();
      if (controller.signal.aborted) return;
      if (!r.ok) throw Error(result.message || '日报读取失败。');
      setMessage(`已保存到${destination}。${result.store} · ${result.site} · ${result.day}，第 ${result.revision} 版，共 ${result.products} 个商品。`);
      router.replace(
        '/workbench/marketplace?' +
          new URLSearchParams({
            workspace_id: workspace,
            store: result.store,
            site: result.site,
            end: result.day,
          }),
        { scroll: false },
      );
      router.refresh();
    } catch (err) {
      if (controller.signal.aborted) return;
      setMessage(
        err instanceof SyntaxError
          ? '文件内容不是有效的 JSON。'
          : err instanceof Error
            ? err.message
            : '日报读取失败。',
      );
    } finally {
      pending.current = null;
      setBusy(false);
    }
  }
  const version = (
    <label className="grid gap-1">
      已有日报的版本（首次填 0）
      <input className={field} name="revision" type="number" defaultValue={0} min={0} required />
    </label>
  );
  return (
    <details className="rounded-xl border bg-card p-4">
      <summary className="cursor-pointer font-medium">导入完整日报或从授权连接读取</summary>
      <p className="my-3 text-sm text-muted-foreground">
        每份日报对应一个店铺、站点和业务日。没有订单的商品也应保留。当天确无业务时，商品列表可以留空。
      </p>
      <div id="daily-report-visibility" className="my-3 space-y-1 rounded-lg bg-muted p-3 text-sm">
        <p className="break-words font-medium">完整日报将保存到{destination}。</p>
        <p>{teamName === null ? '只有你可以在个人空间的看板查看日报。' : '能查看这个团队看板的人都可以查看这份日报。'}
          助手开启日报查询后，只能查到提问人有权查看的日报。</p>
        <p>停用连接会停止取新数据。之前保存的日报仍可在这个空间查看。</p>
      </div>
      <form aria-label="从本地文件导入日报" aria-describedby="daily-report-visibility" onSubmit={submit} className="flex flex-wrap items-end gap-3 text-sm">
        <label className="grid gap-1">
          本地 JSON 日报
          <input className={field} type="file" name="file" accept=".json,application/json" required />
        </label>
        {version}
        <button className={field} disabled={busy} aria-describedby="daily-report-visibility">
          导入日报
        </button>
        <a
          download="temu-daily-example.json"
          className="text-primary underline"
          href={'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(sample, null, 2))}
        >
          下载格式示例
        </a>
      </form>
      {connections.length > 0 && (
        <form aria-label="从授权连接读取日报" aria-describedby="daily-report-visibility" onSubmit={submit} className="mt-4 flex flex-wrap items-end gap-3 text-sm">
          <label className="grid gap-1">
            只读数据源
            <select className={field} name="connection">
              {connections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          {['store', 'site', 'day'].map((name, i) => (
            <label className="grid gap-1" key={name}>
              {['店铺', '站点', '业务日期'][i]}
              <input className={field} name={name} type={i === 2 ? 'date' : 'text'} required />
            </label>
          ))}
          {version}
          <button className={field} disabled={busy} aria-describedby="daily-report-visibility">
            读取并保存
          </button>
        </form>
      )}
      <p role="status" className="mt-2 text-sm">
        {busy ? '正在读取日报…' : message}
      </p>
    </details>
  );
}
