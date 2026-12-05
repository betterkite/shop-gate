'use client';

import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { inspectDescription, MAX_DESCRIPTION_BYTES } from '@/lib/workbench/connections/openapi-description';
import type { CatalogItem, ConnectionDashboard, OpenApiDetails } from '@/lib/workbench/connections/types';

const field = 'block w-full rounded-md border bg-background px-3 py-2 text-sm';
const typeNames = { string: '文本', integer: '整数', number: '数值', boolean: '布尔值' };

export function OperationParameters({ details }: { details: OpenApiDetails }) {
  if (!details.parameters.length) return <p className="text-xs text-muted-foreground">无需参数，使用空对象 {} 即可读取。</p>;
  return <ul className="space-y-1 text-xs text-muted-foreground">{details.parameters.map(p =>
    <li key={p.name}><code className="text-foreground">{p.name}</code> · {p.location === 'path' ? '路径' : '查询'} · {typeNames[p.type]} · {p.required ? '必填' : '可选'}</li>
  )}</ul>;
}

type Props = { canRegister:boolean; data: ConnectionDashboard; busy: boolean; bind: (item: CatalogItem) => void };
function Operations({ serviceId, data, busy, bind, canRegister }: Props & { serviceId: string }) {
  const items = data.catalog.filter(item => item.openapi?.serviceId === serviceId);
  const service = data.openapiServices.find(s => s.id === serviceId)!;
  const [description, setDescription] = useState('');
  const [preview, setPreview] = useState<{ ids: string[]; diagnostics: string[] } | null>(null);
  const [chosen, setChosen] = useState('');
  const [fileError, setFileError] = useState('');
  const fileVersion = useRef(0);
  const available = preview ? items.filter(item => preview.ids.includes(item.id)) : items;
  const selected = available.find(item => item.id === chosen) ?? available[0];
  const bound = selected && data.connections.find(c => c.current && c.catalogId === selected.id);
  function update(text: string) {
    fileVersion.current++; setDescription(text); setPreview(null); setFileError('');
  }
  function compare() {
    const result = inspectDescription(description, items.map(item => ({ operationId: item.method, path: item.openapi!.path })));
    const ids: string[] = [];
    for (const op of result.operations) {
      const item = items.find(candidate => candidate.method === op.operationId)!;
      const params = op.parameters.map(({ name, location, type, required }) => ({ name, location, type, required }));
      if (JSON.stringify(params) === JSON.stringify(item.openapi!.parameters)) ids.push(item.id);
      else result.diagnostics.push(op.operationId + ' · 本地参数与已登记的操作不一致。');
    }
    setPreview({ ids, diagnostics: result.diagnostics });
  }

  return <div className="space-y-3">
    {service.diagnostics.map((note, i) => <p key={i} className="text-xs text-muted-foreground">{note}</p>)}
    <details className="rounded-md border p-3 text-sm"><summary className="cursor-pointer font-medium">从本地 OpenAPI JSON 筛选</summary>
      <div className="mt-3 space-y-2">
        <label className="block">选择描述文件
          <input type="file" accept=".json,application/json" className="mt-1 block max-w-full text-xs" onChange={async e => {
            const file = e.currentTarget.files?.[0];
            update('');
            if (!file) return;
            if (file.size > MAX_DESCRIPTION_BYTES) { setFileError('文件超出 64 KiB。'); return; }
            const version = fileVersion.current;
            try { const text = await file.text(); if (version === fileVersion.current) update(text); }
            catch { if (version === fileVersion.current) setFileError('文件读取失败。'); }
          }} />
        </label>
        <label className="block">或粘贴 JSON 描述
          <textarea className={field + ' mt-1 font-mono'} rows={4} maxLength={MAX_DESCRIPTION_BYTES} value={description} onChange={e => update(e.target.value)} />
        </label>
        <p className="text-xs text-muted-foreground">文件在浏览器内解析，连接使用运维登记的服务地址。</p>
        {fileError && <p role="alert">{fileError}</p>}
        <Button size="sm" variant="outline" disabled={!description.trim()} onClick={compare}>解析并筛选</Button>
      </div>
    </details>
    {preview && <div aria-live="polite" className="space-y-1 text-xs">
      <p>匹配 {available.length} 项已登记的 GET 操作。</p>
      {preview.diagnostics.map((message, i) => <p key={i}>{message}</p>)}
      <Button size="sm" variant="link" onClick={() => setPreview(null)}>查看此服务全部操作</Button>
    </div>}
    {selected ? <>
      <label className="block text-xs text-muted-foreground">只读 GET 操作
        <select className={field + ' mt-1'} value={selected.id} disabled={busy} onChange={e => setChosen(e.target.value)}>
          {available.map(item => <option key={item.id} value={item.id}>{item.method}</option>)}
        </select>
      </label>
      <code className="block break-all text-sm">GET {selected.openapi!.path}</code>
      <OperationParameters details={selected.openapi!} />
      <Button size="sm" disabled={busy || !selected.ready || (!canRegister && !bound)} onClick={() => bind(selected)}>
        {bound ? '查看操作绑定' : '绑定只读操作'}
      </Button>
    </> : <p className="text-sm text-muted-foreground">当前没有可选操作。</p>}
  </div>;
}

export function OpenApiCatalog(props: Props) {
  const [id, setId] = useState('');
  const services = props.data.openapiServices;
  const service = services.find(s => s.id === id) ?? services[0];
  if (!service) return null;
  return <section className="mt-4 space-y-3 border-t pt-4"><h3 className="font-semibold">OpenAPI 操作目录</h3>
    <label className="block text-xs text-muted-foreground">已登记的服务
      <select className={field + ' mt-1'} value={service.id} disabled={props.busy} onChange={e => setId(e.target.value)}>
        {services.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}
      </select>
    </label>
    <Operations key={service.id} {...props} serviceId={service.id} />
  </section>;
}
