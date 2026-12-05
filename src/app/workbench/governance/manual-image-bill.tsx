'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { money } from '@/lib/workbench/images/contracts';

export function ManualImageBill({ workspace, id, cap }: { workspace: string; id: string; cap: number }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    const amount = String(form.get('amount') ?? '');
    const parts = /^(\d{1,8})(?:\.(\d{1,2}))?$/.exec(amount);
    if (!parts) return setFeedback('请填写最多两位小数的人民币金额。');
    const cents = Number(parts[1]) * 100 + Number((parts[2] ?? '').padEnd(2, '0'));
    if (cents > cap) return setFeedback('金额超过本次确认上限。');
    setBusy(true);
    setFeedback('');
    try {
      const response = await fetch(
        '/api/workbench/governance/images?' + new URLSearchParams({ workspace_id: workspace }),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'settle',
            id,
            actualCents: cents,
            billLine: form.get('line'),
            evidence: form.get('evidence'),
          }),
        },
      );
      const body = await response.json();
      if (!response.ok) throw Error(body.message ?? '核销失败，请核对原记录。');
      setFeedback('已记录实际费用 ' + money(body.actualCents));
      router.refresh();
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : '核销失败，请核对原记录。');
    } finally {
      setBusy(false);
    }
  }
  return (
    <details>
      <summary className="cursor-pointer text-primary">按账单人工核销</summary>
      <form onSubmit={submit} className="mt-2">
        <fieldset disabled={busy} className="grid max-w-lg gap-2">
          <label>
            人民币实扣金额（上限 {money(cap)}，确认未扣费时填 0）
            <input
              name="amount"
              inputMode="decimal"
              required
              maxLength={11}
              className="block rounded border bg-background p-1"
            />
          </label>
          <label>
            供应商账单行标识（账单号及行号）
            <input
              name="line"
              required
              maxLength={160}
              className="block w-full rounded border bg-background p-1"
            />
          </label>
          <label>
            核对依据
            <input
              name="evidence"
              required
              maxLength={600}
              className="block w-full rounded border bg-background p-1"
            />
          </label>
          <button className="w-fit rounded border px-3 py-1" type="submit">
            {busy ? '正在核销…' : '确认金额并入账'}
          </button>
        </fieldset>
        <p role="status">{feedback}</p>
      </form>
    </details>
  );
}
