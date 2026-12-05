'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import {
  compression,
  compressionLabels,
  qualityLabels,
  type DefaultsView,
  type ImageChoice,
  type TextChoice,
} from '@/lib/workbench/model-defaults/contracts';
import { money } from '@/lib/workbench/images/contracts';

const field = 'mt-1 w-full rounded border bg-background p-2';
function textKey(value: TextChoice) {
  return JSON.stringify([
    value.model,
    'id' in value ? value.id : null,
    'revision' in value ? value.revision : null,
  ]);
}
function imageKey(value: ImageChoice) {
  return JSON.stringify([value.binding, value.provider, value.model, value.quality]);
}

export function WorkspaceDefaultsPanel({ workspaceId, view }: { workspaceId: string; view: DefaultsView }) {
  const { current, textOptions, imageOptions } = view;
  const [text, chooseText] = useState(current.text ? textKey(current.text) : '');
  const [image, chooseImage] = useState(current.image ? imageKey(current.image) : '');
  const [policy, setPolicy] = useState(current.compression);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const router = useRouter();
  const chosenText = textOptions.find((o) => textKey(o.value) === text);
  const chosenImage = imageOptions.find((o) => imageKey(o) === image);
  const staleText = !!text && !chosenText;
  const staleImage = !!image && !chosenImage;

  async function save(e: FormEvent) {
    e.preventDefault();
    if (busy || staleText || staleImage) return;
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch(
        '/api/workbench/model-connections?' +
          new URLSearchParams({ workspace_id: workspaceId, defaults: '1' }),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          cache: 'no-store',
          body: JSON.stringify({
            revision: current.revision,
            compression: policy,
            text: chosenText?.value ?? null,
            image: chosenImage
              ? {
                  binding: chosenImage.binding,
                  provider: chosenImage.provider,
                  model: chosenImage.model,
                  quality: chosenImage.quality,
                }
              : null,
          }),
        },
      );
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? '保存失败。');
      setMessage('默认配置已保存。');
      router.refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '无法保存，请稍后重试。');
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={save} className="rounded-lg border p-4">
      <fieldset disabled={busy} className="grid gap-3">
        <legend className="font-semibold">工作区默认模型</legend>
        <p className="text-sm text-muted-foreground">
          文本设置用于新建助手。商品图工作室和助手准备新方案时使用当前生图设置。
        </p>
        <label>
          默认文本模型
          <select className={field} value={text} onChange={(e) => chooseText(e.target.value)}>
            <option value="">沿用部署默认模型</option>
            {staleText && (
              <option disabled value={text}>
                原模型连接已不可用，请重新选择
              </option>
            )}
            {textOptions.map((o) => (
              <option key={textKey(o.value)} value={textKey(o.value)}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          上下文压缩策略
          <select
            className={field}
            value={policy}
            onChange={(e) => setPolicy(compression.parse(e.target.value))}
          >
            {compression.options.map((key) => (
              <option key={key} value={key}>
                {compressionLabels[key]}
              </option>
            ))}
          </select>
        </label>
        <label>
          默认生图模型与画质
          <select className={field} value={image} onChange={(e) => chooseImage(e.target.value)}>
            <option value="">沿用本空间部署配置</option>
            {staleImage && (
              <option disabled value={image}>
                原生图配置已不可用，请重新选择
              </option>
            )}
            {imageOptions.map((o) => (
              <option key={imageKey(o)} value={imageKey(o)}>
                {o.model} · {qualityLabels[o.quality]} · 估价 {money(o.estimateCents)} · 上限{' '}
                {money(o.capCents)}
              </option>
            ))}
          </select>
        </label>
        {view.imageStatus && (
          <p className="text-sm" role="status">
            {view.imageStatus}
          </p>
        )}
        <button className="w-fit rounded border px-3 py-2" disabled={staleText || staleImage}>
          保存默认配置
        </button>
        <p role="status" className="text-sm">
          {message || (current.revision ? '配置版本 r' + current.revision : '')}
        </p>
      </fieldset>
    </form>
  );
}
