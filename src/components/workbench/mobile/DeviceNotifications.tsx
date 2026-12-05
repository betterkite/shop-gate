'use client';

import { useEffect, useState } from 'react';
const api = '/api/workbench/device-notifications';

async function update(action: string, subscription: PushSubscription) {
  const res = await fetch(api, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, endpoint: subscription.endpoint }),
    cache: 'no-store',
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || '暂时无法修改设备通知。');
  return data.enabled === true;
}

export function DeviceNotifications() {
  const [config, setConfig] = useState<{ key: string; registration: ServiceWorkerRegistration }>();
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    async function load() {
      if (
        !window.isSecureContext ||
        !('PushManager' in window) ||
        !('serviceWorker' in navigator) ||
        !('Notification' in window)
      )
        return;
      const response = await fetch(api, { cache: 'no-store' });
      if (!response.ok) return;
      const { publicKey } = await response.json();
      if (!publicKey) return;
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription();
      const on = subscription ? await update('status', subscription) : false;
      if (active) {
        setEnabled(on);
        setConfig({ key: publicKey, registration });
      }
    }
    void load().catch(() => {});
    return () => {
      active = false;
    };
  }, []);
  if (!config) return null;
  async function toggle() {
    if (!config || busy) return;
    setBusy(true);
    setError('');
    try {
      const manager = config.registration.pushManager;
      let subscription = await manager.getSubscription();
      if (enabled) {
        if (subscription) {
          await update('disable', subscription);
          await subscription.unsubscribe();
        }
        setEnabled(false);
      } else {
        if ((await Notification.requestPermission()) !== 'granted')
          throw new Error('请在浏览器设置中允许工作台通知。');
        if (subscription) await subscription.unsubscribe();
        const key = Uint8Array.from(atob(config.key.replace(/-/g, '+').replace(/_/g, '/')), (character) =>
          character.charCodeAt(0),
        );
        subscription = await manager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
        try {
          setEnabled(await update('enable', subscription));
        } catch (failure) {
          await subscription.unsubscribe();
          throw failure;
        }
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '设备通知未能更新。');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="my-3 rounded-lg border p-3 text-sm">
      <button
        type="button"
        className="rounded-md border px-3 py-2"
        onClick={toggle}
        disabled={busy}
        aria-pressed={enabled}
      >
        {enabled ? '关闭本设备任务通知' : '开启本设备任务通知'}
      </button>
      <p className="mt-2 text-muted-foreground">助手需要补充信息、运行失败或商品图片完成时，提醒这台设备。</p>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
