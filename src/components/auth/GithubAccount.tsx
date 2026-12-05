'use client';
import { useState } from 'react';
import { authClient } from '@/lib/auth/client';
import { Button } from '@/components/ui/button';

export function GithubAccount({
  mode,
  callback = '/',
  accountId,
}: {
  mode: 'login' | 'connect' | 'disconnect';
  callback?: string;
  accountId?: string;
}) {
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState('');
  async function submit() {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      if (mode === 'disconnect') {
        if (!accountId) throw Error('缺少关联账号编号。');
        const result = await authClient.unlinkAccount({ accountId });
        if (result.error) throw Error();
        window.location.reload();
        return;
      }
      const result =
        mode === 'connect'
          ? await authClient.linkSocial({ provider: 'github', callbackURL: '/account/security' })
          : await authClient.signIn.social({ provider: 'github', callbackURL: callback });
      if (result.error) throw Error();
    } catch {
      setMessage(
        mode === 'login'
          ? '登录未完成。请先使用已有账号登录，在账号安全中关联 GitHub。'
          : '操作未完成，请刷新后重试。',
      );
    } finally {
      setBusy(false);
    }
  }
  const label = {
    login: '使用已关联的 GitHub 账号登录',
    connect: '关联 GitHub 账号',
    disconnect: '解除 GitHub 关联',
  }[mode];
  return (
    <div className="space-y-2">
      <Button variant="outline" disabled={busy} type="button" onClick={submit}>
        {label}
      </Button>
      {message && (
        <p role="status" className="text-sm">
          {message}
        </p>
      )}
    </div>
  );
}
