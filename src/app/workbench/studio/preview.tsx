'use client';

import { useEffect, useState } from 'react';
import { previewDocument, previewSandbox } from '@/lib/workbench/studio/preview';
import { type Bundle } from '@/lib/workbench/studio/contracts';
import { button } from './client';

export function Preview({ bundle, start = true }: { bundle: Bundle; start?: boolean }) {
  const [enabled, setEnabled] = useState(start);
  const [doc, setDoc] = useState(''),
    [invalid, setInvalid] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    const task = setTimeout(() => {
      try {
        setDoc(previewDocument(bundle));
        setInvalid(false);
      } catch {
        setDoc('');
        setInvalid(true);
      }
    }, 250);
    return () => clearTimeout(task);
  }, [bundle, enabled]);
  return (
    <section id="studio-preview" className="flex min-w-0 flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-semibold">即时预览</h2>
        <button
          type="button"
          className={button}
          onClick={() => {
            setDoc('');
            setEnabled(!enabled);
          }}
        >
          {enabled ? '暂停预览' : '运行沙箱预览'}
        </button>
      </div>
      {invalid && enabled && (
        <p role="alert" className="text-sm">
          请核对文件大小、路径与 HTML 入口后继续预览。
        </p>
      )}
      {enabled && doc && (
        <iframe
          sandbox={previewSandbox}
          referrerPolicy="no-referrer"
          allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; payment 'none'; display-capture 'none'; usb 'none'; serial 'none'"
          title="应用工坊沙箱预览"
          srcDoc={doc}
          className="min-h-[26rem] w-full flex-1 rounded-lg border bg-white"
        />
      )}
      {!enabled && (
        <p className="rounded-lg border border-dashed p-6 text-sm text-muted-foreground">
          运行后可在隔离窗口内与此版本交互。
        </p>
      )}
    </section>
  );
}
