'use client';

import { useEffect, useState } from 'react';
interface InstallEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}
let deferred: InstallEvent | null = null;
let installedThisVisit = false;
let registration: Promise<ServiceWorkerRegistration | undefined> | undefined;
const action = 'rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted';

export function WorkbenchMobile() {
  const [prompt, setPrompt] = useState<InstallEvent | null>(null),
    [installed, setInstalled] = useState(false);
  const [offline, setOffline] = useState(false),
    [instructions, setInstructions] = useState(false);
  useEffect(() => {
    const display = window.matchMedia('(display-mode: standalone)');
    const updateDisplay = () =>
      setInstalled(
        installedThisVisit ||
          display.matches ||
          (navigator as Navigator & { standalone?: boolean }).standalone === true,
      );
    const network = () => setOffline(!navigator.onLine);
    function available(e: Event) {
      if (!window.matchMedia('(max-width: 1023px)').matches) return;
      e.preventDefault();
      deferred = e as InstallEvent;
      setPrompt(deferred);
    }
    function complete() {
      installedThisVisit = true;
      deferred = null;
      setPrompt(null);
      setInstalled(true);
      setInstructions(false);
    }
    setPrompt(deferred);
    updateDisplay();
    network();
    window.addEventListener('beforeinstallprompt', available);
    window.addEventListener('appinstalled', complete);
    window.addEventListener('online', network);
    window.addEventListener('offline', network);
    display.addEventListener('change', updateDisplay);
    if (window.isSecureContext && 'serviceWorker' in navigator) {
      registration ??= navigator.serviceWorker
        .register('/workbench/service-worker.js', { scope: '/workbench', updateViaCache: 'none' })
        .catch(() => {
          registration = undefined;
          return undefined;
        });
    }
    return () => {
      window.removeEventListener('beforeinstallprompt', available);
      window.removeEventListener('appinstalled', complete);
      window.removeEventListener('online', network);
      window.removeEventListener('offline', network);
      display.removeEventListener('change', updateDisplay);
    };
  }, []);
  async function install() {
    if (!prompt) {
      setInstructions(!instructions);
      return;
    }
    const event = prompt;
    deferred = null;
    setPrompt(null);
    try {
      await event.prompt();
      const { outcome } = await event.userChoice;
      setInstructions(outcome !== 'accepted');
    } catch {
      setInstructions(true);
    }
  }
  return (
    <>
      {offline && (
        <p role="status" className="mb-3 rounded-md border bg-muted px-3 py-2 text-sm">
          当前设备已离线。恢复连接后可继续保存或提交。
        </p>
      )}
      {!installed && (
        <aside aria-label="手机主屏幕" className="mb-3 flex flex-wrap items-center gap-2 lg:hidden">
          <button
            type="button"
            className={action}
            onClick={() => void install()}
            aria-expanded={instructions}
          >
            添加到主屏幕
          </button>
          {instructions && (
            <p className="max-w-sm text-xs text-muted-foreground" role="status">
              在手机浏览器的分享或菜单中选择“添加到主屏幕”或“安装应用”。
            </p>
          )}
        </aside>
      )}
    </>
  );
}
