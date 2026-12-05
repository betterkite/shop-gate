'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import type { BuildReceipt } from '@/lib/workbench/studio/build-contract';
import { studioUrl } from '@/lib/workbench/studio/contracts';
import { button, link, message, panel, request } from './client';

type History = { rows: BuildReceipt[]; more: boolean };
const states: Record<string, string> = {
  pending: '等待执行',
  retry_wait: '等待执行',
  running: '正在构建',
  completed: '已完成',
  failed: '失败',
  interrupted: '已中断',
  cancelled: '已取消',
};
export function BuildHistory({
  ws,
  appId,
  initial,
  inline,
  canBuild,
}: {
  ws: string;
  appId: string;
  initial: History;
  inline: boolean;
  canBuild: boolean;
}) {
  const [history, setHistory] = useState(initial),
    [offset, setOffset] = useState(0),
    [revision, setRevision] = useState(0),
    [error, setError] = useState('');
  const url = '/api/workbench/studio/builds?' + new URLSearchParams({ workspace_id: ws });
  const refresh = useCallback(() => setRevision((n) => n + 1), []);
  useEffect(() => {
    function created() {
      setOffset(0);
      refresh();
    }
    window.addEventListener('studio-build-submitted', created);
    return () => window.removeEventListener('studio-build-submitted', created);
  }, [refresh]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const data = await request<History>(
          url + '&' + new URLSearchParams({ appId, offset: String(offset) }),
          undefined,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        setHistory(data);
        setError('');
        if (data.rows.some((r) => ['pending', 'running', 'retry_wait'].includes(r.state)))
          timer = setTimeout(() => void load(), 3000);
      } catch (e) {
        if (!controller.signal.aborted) setError(message(e));
      }
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [url, appId, offset, revision]);
  async function resume(row: BuildReceipt) {
    try {
      await request(url, { action: 'resume', appId, requestId: row.requestId });
      refresh();
    } catch (e) {
      setError(message(e));
    }
  }
  return (
    <section className={panel + ' space-y-3'} id="studio-build-history">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">构建记录</h2>
        <button type="button" className={button} onClick={refresh}>
          刷新记录
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {!history.rows.length && <p className="text-sm text-muted-foreground">这个草稿还没有构建记录。</p>}
      {history.rows.map((row) => (
        <article key={row.requestId} className="grid gap-2 rounded-lg border p-3 text-sm">
          <p>
            <strong>{states[row.state] ?? row.state}</strong> · 基于 v{row.base} ·{' '}
            {new Date(row.createdAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}（北京时间）
          </p>
          <p className="break-words">{row.instruction}</p>
          {row.failure && <p>{row.failure}</p>}
          {row.resultVersion !== null && (
            <div>
              <Link
                className={link}
                href={studioUrl(ws, { id: appId, version: String(row.resultVersion) }) + '#studio-preview'}
              >
                预览构建版本 v{row.resultVersion}
              </Link>
              {row.advancedHead === false && (
                <p>草稿已发生变更。此次构建单独保存，可预览后使用“恢复”创建新草稿。</p>
              )}
            </div>
          )}
          {inline && canBuild && ['pending', 'retry_wait', 'running'].includes(row.state) && (
            <button className={button + ' justify-self-start'} type="button" onClick={() => void resume(row)}>
              核对并继续执行
            </button>
          )}
          <details>
            <summary className="cursor-pointer">模型与用量</summary>
            <dl className="mt-2 grid gap-1 break-all">
              <div>
                <dt className="inline">归属空间 / 用户：</dt>
                <dd className="inline">
                  {row.workspaceId} / {row.actorId}
                </dd>
              </div>
              <div>
                <dt className="inline">请求编号：</dt>
                <dd className="inline">{row.requestId}</dd>
              </div>
              <div>
                <dt className="inline">模型来源：</dt>
                <dd className="inline">
                  {row.model
                    ? '空间连接 ' + row.model.id + ' · 修订 ' + row.model.revision
                    : '关联项目部署配置'}{' '}
                  · {row.protocol} · {row.requestedModel}
                </dd>
              </div>
              <div>
                <dt className="inline">实际模型：</dt>
                <dd className="inline">{row.reportedModel ?? '未知（无服务回执）'}</dd>
              </div>
              <div>
                <dt className="inline">Token：</dt>
                <dd className="inline">
                  {row.usage
                    ? '输入 ' +
                      row.usage.inputTokens +
                      ' · 输出 ' +
                      row.usage.outputTokens +
                      ' · 缓存命中 ' +
                      (row.usage.cachedInputTokens ?? '未知') +
                      (row.usageFinal ? '' : ' · 非最终回执')
                    : '未知（无用量回执）'}
                </dd>
              </div>
              <div>
                <dt className="inline">冻结费率（元 / 百万 Token）：</dt>
                <dd className="inline">
                  {row.rate
                    ? '输入 ' + row.rate.input + ' · 输出 ' + row.rate.output + ' · 缓存 ' + row.rate.cached
                    : '未知'}
                </dd>
              </div>
              <div>
                <dt className="inline">按回执估算：</dt>
                <dd className="inline">
                  {row.estimatedYuan === null
                    ? '费用未知'
                    : row.estimatedYuan.toLocaleString('zh-CN', { maximumFractionDigits: 9 }) + ' 元'}
                </dd>
              </div>
            </dl>
          </details>
        </article>
      ))}
      <nav className="flex gap-2" aria-label="构建记录分页">
        {offset > 0 && (
          <button className={button} onClick={() => setOffset(Math.max(0, offset - 20))}>
            上一页
          </button>
        )}
        {history.more && (
          <button className={button} onClick={() => setOffset(offset + 20)}>
            下一页
          </button>
        )}
      </nav>
    </section>
  );
}
