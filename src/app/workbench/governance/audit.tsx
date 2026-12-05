'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
export function CheckReceipt({ id, ws }: { id: string; ws: string }) {
  const [busy, setBusy] = useState(false),
    [feedback, setFeedback] = useState(''),
    router = useRouter();
  async function check() {
    setBusy(true);
    try {
      const r = await fetch('/api/workbench/governance/images?' + new URLSearchParams({ workspace_id: ws }), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      });
      const body = await r.json();
      if (!r.ok) throw Error(body.message || '回执暂不可用。');
      setFeedback(body.manual ? '该请求已人工核销，服务商回执可在核销记录中查看。'
        : body.actualCents === null ? '服务商尚未返回可确认的费用。' : '已收到费用回执。');
      router.refresh();
    } catch (e) {
      setFeedback(e instanceof Error ? e.message : '核对失败。');
    } finally {
      setBusy(false);
    }
  }
  return (
    <span>
      <button type="button" disabled={busy} onClick={check} className="text-primary underline">
        {busy ? '核对中…' : '查询费用回执'}
      </button>{' '}
      <span role="status">{feedback}</span>
    </span>
  );
}
