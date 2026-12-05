'use client';
import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import type { policyView } from '@/lib/workbench/governance/store';

type Policy = Awaited<ReturnType<typeof policyView>>;
const field = 'w-full rounded-md border bg-background px-3 py-2 text-sm';
export function PolicyForm({ workspace, policy }: { workspace: string; policy: Policy }) {
  const router = useRouter();
  const [rows, setRows] = useState(() => Object.entries(policy.rates).map(([model, r]) => ({ model, ...r })));
  const [message, setMessage] = useState(''),
    [busy, setBusy] = useState(false);
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const form = new FormData(e.currentTarget);
    const val = (key: string, multiplier = 1) =>
      String(form.get(key) || '').trim() === '' ? null : Math.round(Number(form.get(key)) * multiplier);
    const rates = Object.fromEntries(rows.map(({ model, ...rate }) => [model.trim(), rate]));
    if (Object.keys(rates).length !== rows.length) {
      setMessage('每个模型仅需填写一组费率。');
      return;
    }
    const privateChatDays = val('days');
    if (
      privateChatDays !== null &&
      privateChatDays !== policy.privateChatDays &&
      !window.confirm('到期的私有对话将自动删除。确认保存此保留期限？')
    )
      return;
    setBusy(true);
    try {
      const response = await fetch(
        '/api/workbench/governance?' + new URLSearchParams({ workspace_id: workspace }),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            revision: policy.revision,
            monthlyTokens: val('tokens'),
            monthlyImageCents: val('images', 100),
            storageBytes: val('storage', 1048576),
            privateChatDays,
            rates,
          }),
        },
      );
      const data = await response.json();
      if (!response.ok) throw Error(data.message || '保存失败。');
      setMessage('已保存第 ' + data.revision + ' 版设置。');
      router.refresh();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : '保存失败。');
    } finally {
      setBusy(false);
    }
  }
  const fields = [
    ['tokens', '每月文本预算（词元）', policy.monthlyTokens, 1],
    [
      'images',
      '每月图片预算（元）',
      policy.monthlyImageCents === null ? null : policy.monthlyImageCents / 100,
      0.01,
    ],
    [
      'storage',
      '资料存储额度（MiB）',
      policy.storageBytes === null ? null : policy.storageBytes / 1048576,
      0.000001,
    ],
    ['days', '未共享私有对话的保留天数', policy.privateChatDays, 1],
  ] as const;
  return (
    <form className="space-y-4 rounded-xl border bg-card p-5" onSubmit={save}>
      <h2 className="text-lg font-semibold">预算和资料保留</h2>
      <p className="text-sm text-muted-foreground">
        留空表示未设置上限。存储额度涵盖对话文件、知识与技能版本、工坊文件版本、参考图和已确认的成图。系统会为执行中的任务预留额度。
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        {fields.map(([key, label, value, step]) => (
          <label className="text-sm" key={key}>
            {label}
            <input
              className={field}
              type="number"
              name={key}
              min={key === 'days' ? 7 : 0}
              max={key === 'days' ? 3650 : undefined}
              step={step}
              defaultValue={value ?? ''}
            />
          </label>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">
        保留期限为 7 至 3650 天。后台按最后活动时间清理到期的未共享对话，并保留执行中和有排队提问的对话。
      </p>
      <h3 className="font-medium">模型估算费率</h3>
      <p className="text-xs text-muted-foreground">
        按每百万词元填写人民币金额。每次运行保存当时的费率，以便日后核对。
      </p>
      {rows.map((row, i) => (
        <div key={i} className="grid items-end gap-2 sm:grid-cols-5">
          <label className="text-xs">
            模型标识
            <input
              className={field}
              value={row.model}
              required
              maxLength={160}
              onChange={(e) => setRows(rows.map((r, j) => (i === j ? { ...r, model: e.target.value } : r)))}
            />
          </label>
          {(['input', 'cached', 'output'] as const).map((key, j) => (
            <label className="text-xs" key={key}>
              {['输入', '缓存命中输入', '输出'][j]}
              <input
                type="number"
                className={field}
                min={0}
                max={1000000}
                step="any"
                required
                value={row[key]}
                onChange={(e) =>
                  setRows(rows.map((r, k) => (i === k ? { ...r, [key]: Number(e.target.value) } : r)))
                }
              />
            </label>
          ))}
          <button
            type="button"
            onClick={() => setRows(rows.filter((_, j) => j !== i))}
            className="text-sm underline"
          >
            移除此费率
          </button>
        </div>
      ))}
      <div className="flex flex-wrap gap-3">
        <button
          type="button"
          onClick={() => setRows([...rows, { model: '', input: 0, cached: 0, output: 0 }])}
          className="rounded-md border px-3 py-2 text-sm"
        >
          添加模型费率
        </button>
        <button disabled={busy} className="rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground">
          保存空间设置
        </button>
      </div>
      {message && <p role="status">{message}</p>}
    </form>
  );
}
