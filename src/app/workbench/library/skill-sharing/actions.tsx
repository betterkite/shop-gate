'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { referencePath } from '@/lib/workbench/library/types';

function useShareAction(workspaceId: string) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  async function submit(data: { action: string } & Record<string, unknown>) {
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch(
        '/api/workbench/library/skill-sharing?' + new URLSearchParams({ workspace_id: workspaceId }),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(data),
          cache: 'no-store',
        },
      );
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || '操作失败，请稍后重试。');
      if (data.action === 'import') router.push(referencePath(workspaceId, result.id, 1) + '&drafts=1');
      setMessage(
        data.action === 'revoke'
          ? '已撤回分享。'
          : data.action === 'import'
            ? '已导入固定版本。'
            : '已发送到目标工作区的技能分享列表。',
      );
      router.refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '请求失败。');
    } finally {
      setBusy(false);
    }
  }
  return { submit, busy, message };
}
export function OfferSkill({
  workspaceId,
  skillId,
  digest,
  version,
}: {
  workspaceId: string;
  skillId: string;
  digest: string;
  version: number;
}) {
  const { submit, busy, message } = useShareAction(workspaceId);
  const [lookup, setLookup] = useState<string | null>(null);
  const [destinations, setDestinations] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    if (lookup === null) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void fetch('/api/workbench/spaces?' + new URLSearchParams({ q: lookup, page: '1' }), {
        cache: 'no-store',
        signal: controller.signal,
      })
        .then(async (response) => {
          if (!response.ok) throw new Error('directory unavailable');
          const data: { personal: string; rows: { id: string; name: string }[] } = await response.json();
          if (!controller.signal.aborted)
            setDestinations(
              [{ id: data.personal, name: '个人工作区' }, ...data.rows].filter(
                (item) => item.id !== workspaceId,
              ),
            );
        })
        .catch(() => {
          if (!controller.signal.aborted) setDestinations([]);
        });
    }, 180);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [lookup, workspaceId]);
  function share(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const target = String(new FormData(event.currentTarget).get('target') ?? '').trim();
    if (target) void submit({ action: 'share', target, skillId, version, digest });
  }
  return (
    <form className="space-y-2 rounded-lg border p-3" onSubmit={share}>
      <label className="block text-sm font-medium" htmlFor="skill-share-target">
        分享此技能版本到工作区
      </label>
      <div className="flex flex-wrap gap-2">
        <Input
          id="skill-share-target"
          className="max-w-sm"
          name="target"
          required
          maxLength={120}
          list="skill-share-spaces"
          onFocus={(event) => setLookup(event.currentTarget.value)}
          onChange={(event) => setLookup(event.currentTarget.value)}
          placeholder="查找工作区名称或输入编号"
        />
        <datalist id="skill-share-spaces">
          {destinations.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </datalist>
        <Button size="sm" disabled={busy}>
          分享固定版本
        </Button>
      </div>
      {message && (
        <p role="status" className="text-sm">
          {message}
        </p>
      )}
    </form>
  );
}
export function ShareDecision({
  workspaceId,
  grant,
  action,
  digest,
}: {
  workspaceId: string;
  grant: string;
  action: 'import' | 'revoke';
  digest: string;
}) {
  const { submit, busy, message } = useShareAction(workspaceId);
  return (
    <div className="space-y-1">
      <Button
        size="sm"
        variant="outline"
        disabled={busy}
        onClick={() => void submit({ action, id: grant, ...(action === 'import' && { digest }) })}
      >
        {action === 'import' ? '导入为只读草稿' : '撤回分享'}
      </Button>
      {message && (
        <p role="status" className="text-sm">
          {message}
        </p>
      )}
    </div>
  );
}
