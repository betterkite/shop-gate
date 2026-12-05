'use client';

import Image from 'next/image';
import { qualityLabels } from '@/lib/workbench/model-defaults/contracts';
import { Button } from '@/components/ui/button';
import { assetHref, money, purposes, type Plan } from '@/lib/workbench/images/contracts';

export const statusLabel: Record<Plan['state'], string> = {
  quoted: '待确认',
  running: '生成中',
  unknown: '待核对',
  failed: '生成失败',
  complete: '已生成',
};
export const localTime = (iso: string) =>
  new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(iso));

export function PlanPanel({
  plan,
  workspaceId,
  canRun,
  canEdit,
  busy,
  confirm,
  reconcile,
  revise,
  requote,
}: {
  plan: Plan;
  workspaceId: string;
  canRun: boolean;
  canEdit: boolean;
  busy: boolean;
  confirm: () => void;
  reconcile: () => void;
  revise: () => void;
  requote: () => void;
}) {
  const quoted = plan.state === 'quoted';
  return (
    <section className="space-y-4 rounded-xl border bg-card p-5" aria-label="当前方案">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">
          {purposes[plan.purpose].label}
          {plan.version ? ' · v' + plan.version : '方案'}
        </h2>
        <span className="text-sm text-muted-foreground">{statusLabel[plan.state]}</span>
      </header>
      <p className="text-sm">
        {plan.provider === 'openai-images' ? 'OpenAI Images' : '工作区图像网关'} · {plan.model} ·{' '}
        {plan.size.replace('x', ' × ')} · 画质 {qualityLabels[plan.quality ?? (plan.provider === 'openai-images' ? 'low' : 'provider')]} · 1 张
        {plan.defaultsRevision ? ' · 空间配置 r' + plan.defaultsRevision : ''}
      </p>
      {plan.parentId && (
        <figure className="space-y-1">
          <figcaption className="text-sm">本次修改的底图</figcaption>
          <Image
            unoptimized
            src={assetHref(workspaceId, plan.parentId, 'result')}
            alt="所选历史版本"
            width={160}
            height={160}
            className="size-32 rounded-md border object-contain"
          />
        </figure>
      )}
      <div className="flex flex-wrap gap-2" aria-label="方案参考图">
        {plan.referenceIds.map((id, index) => (
          <a key={id} href={assetHref(workspaceId, id, 'reference')} target="_blank" rel="noreferrer">
            <Image
              unoptimized
              src={assetHref(workspaceId, id, 'reference')}
              alt={'查看方案参考图 ' + (index + 1)}
              width={64}
              height={64}
              className="size-16 rounded-md border object-contain"
            />
          </a>
        ))}
      </div>
      <p className="whitespace-pre-wrap break-words rounded-md bg-muted/50 p-3 text-sm">{plan.prompt}</p>
      <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
        <div>
          <dt className="text-muted-foreground">估算费用</dt>
          <dd className="font-medium">{money(plan.estimateCents)}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">
            {plan.provider === 'openai-images' ? '本地预算预留' : '单次扣费上限'}
          </dt>
          <dd className="font-medium">{money(plan.capCents)}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">实际扣费</dt>
          <dd className="font-medium">
            {plan.actualCents !== null
              ? money(plan.actualCents)
              : quoted
                ? '尚未提交'
                : plan.provider === 'openai-images'
                  ? '上游未报告'
                  : '待服务回执'}
          </dd>
        </div>
      </dl>
      {plan.disputedCents !== null && plan.actualCents === null && (
        <p className="text-sm">服务报告 {money(plan.disputedCents)}，超出已确认上限，正在核账。</p>
      )}
      {plan.provider === 'openai-images' && (
        <p className="text-sm text-muted-foreground">
          确认后，本方案和所选图片会发往 OpenAI。预留额用于工作区预算控制，供应商按其账单收费。Images API
          提供用量信息，单次实际金额须另行核账。
        </p>
      )}
      {plan.provider === 'openai-images' && !quoted && (
        <p className="break-all text-xs">
          客户端请求编号 {plan.id}
          {plan.upstreamId && <> · 服务请求编号 {plan.upstreamId}</>}
        </p>
      )}
      {plan.receiptId && <p className="break-all text-xs text-muted-foreground">扣费回执 {plan.receiptId}</p>}
      {quoted && (
        <p className="text-sm text-muted-foreground">
          报价有效至北京时间 {localTime(plan.expiresAt)}
          。确认时会占用所示预算预留额。
        </p>
      )}
      {plan.message && (
        <p role="status" className="text-sm">
          {plan.message}
        </p>
      )}
      {plan.state === 'complete' && (
        <Image
          unoptimized
          src={assetHref(workspaceId, plan.id, 'result')}
          width={Number(plan.size.split('x')[0])}
          height={Number(plan.size.split('x')[1])}
          alt={purposes[plan.purpose].label + '，版本 ' + plan.version}
          className="max-h-[32rem] w-full rounded-md border object-contain"
        />
      )}
      <div className="flex flex-wrap gap-2">
        {quoted && canRun && (
          <Button disabled={busy} onClick={confirm}>
            确认生成 · 预留 {money(plan.capCents)}
          </Button>
        )}
        {(quoted || plan.state === 'failed') && canEdit && (
          <Button variant="outline" disabled={busy} onClick={requote}>
            沿用要求重新报价
          </Button>
        )}
        {plan.provider === 'gateway-v1' &&
          !quoted &&
          (plan.actualCents === null || plan.state === 'unknown' || plan.state === 'running') &&
          canRun && (
            <Button variant="outline" disabled={busy} onClick={reconcile}>
              核对生成结果与费用
            </Button>
          )}
        {plan.state === 'complete' && (
          <>
            <Button asChild variant="outline">
              <a href={assetHref(workspaceId, plan.id, 'result', true)} download>
                下载此版本
              </a>
            </Button>
            {canEdit && (
              <Button variant="secondary" disabled={busy} onClick={revise}>
                基于此版本修改
              </Button>
            )}
          </>
        )}
      </div>
    </section>
  );
}
