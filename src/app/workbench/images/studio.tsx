'use client';

import Image from 'next/image';
import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  assetHref,
  historyPageSize,
  money,
  purposes,
  type ImageUsage,
  type Plan,
  type PlanInput,
  type Purpose,
  type ReferenceInfo,
} from '@/lib/workbench/images/contracts';
import { PlanPanel, localTime, statusLabel } from './plan-panel';
import { ReferencePicker } from './reference-picker';

type History = { plans: Plan[]; hasMore: boolean; usage: ImageUsage };
type Props = {
  workspaceId: string;
  references: ReferenceInfo[];
  history: History;
  initialPlan: Plan | null;
  canEdit: boolean;
  canRun: boolean;
  enabled: boolean;
};

export function ImageStudio({
  workspaceId,
  references,
  history,
  initialPlan,
  canEdit,
  canRun,
  enabled,
}: Props) {
  const [items, setItems] = useState(references);
  const [selected, setSelected] = useState<string[]>([]);
  const [purpose, setPurpose] = useState<Purpose>('listing');
  const [instructions, setInstructions] = useState('');
  const [base, setBase] = useState<Plan | null>(null);
  const [active, setActive] = useState<Plan | null>(initialPlan);
  const [series, setSeries] = useState(initialPlan?.seriesId);
  const [pendingOnly, setPendingOnly] = useState(false);
  const [page, setPage] = useState(history);
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState('');
  const [uploading, setUploading] = useState(false);
  const locked = !!busy || uploading;
  const [error, setError] = useState('');
  const editor = useRef<HTMLTextAreaElement>(null);
  async function request<T>(path: string, data?: unknown): Promise<T> {
    const url = new URL('/api/workbench/images/plans' + path, window.location.origin);
    url.searchParams.set('workspace_id', workspaceId);
    const response = await fetch(
      url,
      data === undefined
        ? { cache: 'no-store' }
        : {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-shopgate-request': 'same-origin' },
            body: JSON.stringify(data),
          },
    );
    const result = await response.json();
    if (!response.ok) throw new Error(result.message || '商品图操作失败。');
    return result;
  }
  async function run(label: string, action: () => Promise<void>) {
    setBusy(label);
    setError('');
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : '请求未完成，请刷新记录核对状态。');
    } finally {
      setBusy('');
    }
  }
  async function browse(
    next: number,
    filter: { series?: string; pending?: boolean } = { series, pending: pendingOnly },
  ) {
    const query = new URLSearchParams({ offset: String(next) });
    if (filter.series) query.set('series_id', filter.series);
    if (filter.pending) query.set('awaiting_receipt', '1');
    const result = await request<History>('?' + query);
    setSeries(filter.series);
    setPendingOnly(!!filter.pending);
    setPage(result);
    setOffset(next);
  }
  function quote() {
    const input: PlanInput = base
      ? { kind: 'revise', parentId: base.id, instructions }
      : { kind: 'generate', referenceIds: selected, purpose, instructions };
    void run('正在准备方案…', async () => {
      setActive(await request<Plan>('', input));
      await browse(0, {});
    });
  }
  function submit(action: 'confirm' | 'reconcile') {
    if (!active) return;
    const data = action === 'confirm' ? { confirmed: true, capCents: active.capCents } : {};
    void run(action === 'confirm' ? '正在提交并等待成图…' : '正在核对回执…', async () => {
      const updated = await request<Plan>('/' + active.id + '/' + action, data);
      setActive(updated);
      await browse(offset);
    });
  }
  function requote(plan: Plan) {
    const input: PlanInput = plan.parentId
      ? { kind: 'revise', parentId: plan.parentId, instructions: plan.instructions }
      : {
          kind: 'generate',
          purpose: plan.purpose,
          referenceIds: plan.referenceIds,
          instructions: plan.instructions,
        };
    void run('正在重新报价…', async () => {
      setActive(await request<Plan>('', input));
      await browse(0, {});
    });
  }
  function revise(plan: Plan) {
    setBase(plan);
    setInstructions('');
    setActive(null);
    editor.current?.focus();
  }
  return (
    <div className="space-y-5">
      {!enabled && (
        <p role="status" className="rounded-md bg-muted p-3 text-sm">
          管理员尚未启用商品图模型与预算。可以先准备参考图、查看和下载已有版本。
        </p>
      )}
      <section className="space-y-2 rounded-xl border bg-card p-4" aria-label="我的本月用量">
        <h2 className="font-semibold">我在此工作区的本月用量</h2>
        <p className="text-sm">
          已提交 {page.usage.submitted} 次，成图 {page.usage.completed} 张。已核实扣费{' '}
          {money(page.usage.chargedCents)}，待回执占用 {money(page.usage.heldCents)}。
        </p>
        <p className="text-xs text-muted-foreground">
          按确认时间归入 UTC 自然月，本月有 {page.usage.awaitingReceipt} 笔待回执。
        </p>
      </section>
      {active && (
        <PlanPanel
          plan={active}
          workspaceId={workspaceId}
          busy={locked}
          canRun={canRun && enabled}
          canEdit={canEdit && enabled}
          confirm={() => submit('confirm')}
          reconcile={() => submit('reconcile')}
          revise={() => revise(active)}
          requote={() => requote(active)}
        />
      )}
      {canEdit && (
        <div className="space-y-4">
          {base ? (
            <div className="flex items-center gap-4 rounded-lg border p-3">
              <Image
                unoptimized
                width={72}
                height={72}
                src={assetHref(workspaceId, base.id, 'result')}
                alt="本次修改底图"
                className="size-16 object-contain"
              />
              <p className="flex-1 text-sm">
                正在修改{purposes[base.purpose].label} v{base.version}，沿用 {base.referenceIds.length}{' '}
                张商品参考图。
              </p>
              <Button
                variant="outline"
                size="sm"
                disabled={locked}
                onClick={() => {
                  setBase(null);
                  setInstructions('');
                  setActive(null);
                }}
              >
                返回新建
              </Button>
            </div>
          ) : (
            <ReferencePicker
              workspaceId={workspaceId}
              items={items}
              selected={selected}
              onSelect={(ids) => {
                setSelected(ids);
                setActive(null);
              }}
              onUpload={(item) =>
                setItems((previous) => [item, ...previous.filter((old) => old.id !== item.id)])
              }
              disabled={locked}
              canUpload={canEdit}
              onBusy={setUploading}
            />
          )}
          <fieldset disabled={locked} className="space-y-3 rounded-xl border bg-card p-4">
            <legend className="px-1 font-semibold">{base ? '修改要求' : '用途与要求'}</legend>
            {!base && (
              <label className="block text-sm">
                图片用途
                <select
                  className="ml-2 rounded border bg-background p-2"
                  value={purpose}
                  onChange={(e) => {
                    setPurpose(e.target.value as Purpose);
                    setActive(null);
                  }}
                >
                  {Object.entries(purposes).map(([key, value]) => (
                    <option key={key} value={key}>
                      {value.label} · {value.size}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="block text-sm">
              {base
                ? '要调整的画面细节'
                : selected.length
                  ? '补充要求（选填）'
                  : '商品描述（未选参考图时必填）'}
              <textarea
                className="mt-1 block w-full rounded-md border bg-background p-2"
                ref={editor}
                rows={3}
                value={instructions}
                maxLength={1000}
                onChange={(e) => {
                  setInstructions(e.target.value);
                  setActive(null);
                }}
              />
            </label>
            <Button
              variant="secondary"
              disabled={!enabled || (base ? !instructions.trim() : !selected.length && !instructions.trim())}
              onClick={quote}
            >
              查看方案与报价
            </Button>
          </fieldset>
        </div>
      )}
      {busy && (
        <p role="status" className="text-sm">
          {busy}
        </p>
      )}
      {error && (
        <p role="alert" className="rounded-md border p-3 text-sm text-destructive">
          {error}
        </p>
      )}

      <section className="space-y-3 rounded-xl border bg-card p-4" aria-label="方案与版本">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">
            {series
              ? '同组修改历史 · ' + series.slice(0, 8)
              : pendingOnly
                ? '全部待回执记录'
                : '我的方案与版本'}
          </h2>
          <Button
            size="sm"
            variant="ghost"
            disabled={locked}
            onClick={() =>
              void run('正在刷新…', async () => {
                if (active) setActive(await request<Plan>('/' + active.id));
                await browse(0);
              })
            }
          >
            刷新
          </Button>
        </div>
        <nav aria-label="版本筛选" className="flex flex-wrap gap-2">
          {(series || pendingOnly) && (
            <Button
              size="sm"
              variant="outline"
              disabled={locked}
              onClick={() => void run('正在加载…', () => browse(0, {}))}
            >
              全部记录
            </Button>
          )}
          {active && active.seriesId !== series && (
            <Button
              size="sm"
              variant="outline"
              disabled={locked}
              onClick={() => void run('正在加载…', () => browse(0, { series: active.seriesId }))}
            >
              查看当前图片的修改历史
            </Button>
          )}
          {!pendingOnly && (
            <Button
              size="sm"
              variant="outline"
              disabled={locked}
              onClick={() => void run('正在加载…', () => browse(0, { pending: true }))}
            >
              查看待回执记录
            </Button>
          )}
        </nav>
        {page.plans.length === 0 && <p className="text-sm text-muted-foreground">当前范围没有商品图记录。</p>}
        <ul className="divide-y">
          {page.plans.map((plan) => (
            <li key={plan.id}>
              <button
                className="flex w-full items-center justify-between gap-3 py-3 text-left text-sm hover:bg-muted/50"
                disabled={locked}
                onClick={() => {
                  setActive(plan);
                  setError('');
                }}
              >
                <span>
                  {purposes[plan.purpose].label} · {plan.seriesId.slice(0, 8)}{' '}
                  {plan.version ? '· v' + plan.version : ''}
                  <small className="block text-muted-foreground">
                    {localTime(plan.createdAt)} · {plan.parentId ? '修改' : '新建'}
                  </small>
                </span>
                <span>{statusLabel[plan.state]}</span>
              </button>
            </li>
          ))}
        </ul>
        <div className="flex gap-2">
          {offset > 0 && (
            <Button
              variant="outline"
              size="sm"
              disabled={locked}
              onClick={() => void run('正在加载…', () => browse(offset - historyPageSize))}
            >
              上一页
            </Button>
          )}
          {page.hasMore && (
            <Button
              variant="outline"
              size="sm"
              disabled={locked}
              onClick={() => void run('正在加载…', () => browse(offset + historyPageSize))}
            >
              下一页
            </Button>
          )}
        </div>
      </section>
    </div>
  );
}
