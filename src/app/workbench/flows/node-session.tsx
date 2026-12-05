import Link from 'next/link';
import { stageLabels } from '@/lib/workbench/agents/contracts';
import type { getNodeSession } from '@/lib/workbench/flows/node-session';
import { planHref } from '@/lib/workbench/images/contracts';
import { btn, caption, card, displayTime, href, states } from './view';

type Session = Awaited<ReturnType<typeof getNodeSession>>;
const material = 'max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted p-3 text-sm';
const toolLabels = {
  tool_started: '发起工具调用',
  tool_completed: '工具成功',
  tool_failed: '工具失败',
} as const;

export function NodeSession({ workspaceId, session }: { workspaceId: string; session: Session }) {
  const { node, runId, progress, attempts } = session;
  const runLink = href(workspaceId, { run_id: runId });
  const self = href(workspaceId, { run_id: runId, node_id: node.id });
  return (
    <section className="space-y-4">
      <header className={card}>
        <h2 className="text-xl font-semibold">{node.name} · 节点子会话</h2>
        <p>
          {session.name} v{session.version} · {node.role && node.role + ' · '}
          <Link
            className="text-primary underline"
            href={
              '/workbench/agents?' +
              new URLSearchParams({
                workspace_id: workspaceId,
                agent_id: node.agentId,
                version: String(node.version),
              })
            }
          >
            助手 {node.agentId} v{node.version}
          </Link>
        </p>
        <p className={caption}>
          运行 {runId} · {states[progress.status]}
        </p>
        <div className="flex flex-wrap gap-2">
          <Link className={btn} href={runLink + '#flow-node-' + node.id}>
            返回任务节点
          </Link>
          {session.rerunOf && (
            <Link className={btn} href={href(workspaceId, { run_id: session.rerunOf, node_id: node.id })}>
              上次运行的子会话
            </Link>
          )}
          {session.canvas && (
            <Link
              className={btn}
              href={
                '/api/workbench/flows/jobs/canvases/' +
                encodeURIComponent(session.canvas.sessionId) +
                '?' +
                new URLSearchParams({ workspace_id: workspaceId, version: String(session.canvas.version) })
              }
            >
              本次运行的画布回执 v{session.canvas.version}
            </Link>
          )}
        </div>
      </header>
      {!attempts.length && (
        <div className={card}>
          <p>
            {progress.status === 'pending' || progress.status === 'skipped'
              ? '此节点尚无执行尝试。'
              : '本次运行没有保存节点子会话明细，历史记录可在任务节点查看。'}
          </p>
          {progress.output !== undefined && (
            <>
              <h3>节点已保存的输出</h3>
              <pre className={material}>{progress.output}</pre>
            </>
          )}
        </div>
      )}
      {attempts.map((attempt) => (
        <article key={attempt.attempt} id={'attempt-' + attempt.attempt} className={card}>
          <h3 className="font-semibold">
            <Link href={self + '#attempt-' + attempt.attempt}>尝试 {attempt.attempt}</Link>
            {' · '}
            {attempt.status === 'retried' ? '数据库冲突，已沿用原操作重试' : states[attempt.status]}
          </h3>
          <p className={caption}>
            领取于 {displayTime(attempt.startedAt.toISOString())}
            {attempt.finishedAt && ' · 结束于 ' + displayTime(attempt.finishedAt.toISOString())}
          </p>
          {attempt.dispatchedAt ? (
            <>
              <h4 className="font-medium">提交给助手的指令</h4>
              <pre className={material}>{attempt.instruction}</pre>
              <h4 className="font-medium">本次输入材料</h4>
              <pre className={material}>{attempt.context || '（空）'}</pre>
            </>
          ) : (
            <p className={caption}>未记录派发输入。</p>
          )}
          <h4 className="font-medium">模型与工具回执</h4>
          {attempt.events.length ? (
            <ol className="space-y-2">
              {attempt.events.map((event) => (
                <li key={event.id} className="border-l-2 pl-3 text-sm">
                  <p>
                    {stageLabels[event.stage]} · 第 {event.turn} 轮 ·{' '}
                    {event.kind === 'model' ? '模型尝试 ' + event.modelAttempt : toolLabels[event.kind]} ·{' '}
                    {event.name}
                  </p>
                  <p className={caption}>
                    {displayTime(event.createdAt.toISOString())}
                    {event.durationMs !== null && ' · ' + event.durationMs + ' ms'}
                  </p>
                  {event.toolOperation && <code className="break-all text-xs">{event.toolOperation}</code>}
                  {event.imagePlanId && (
                    <p>
                      <Link
                        className="text-primary underline"
                        href={planHref(workspaceId, event.imagePlanId)}
                      >
                        查看本次工具生成的商品图方案
                      </Link>
                    </p>
                  )}
                </li>
              ))}
            </ol>
          ) : (
            <p className={caption}>尚无模型或工具回执。</p>
          )}
          {attempt.status === 'retried' ? (
            <p>此次尝试未向流程交付输出。</p>
          ) : attempt.output !== null ? (
            <>
              <h4 className="font-medium">节点输出</h4>
              <pre className={material}>{attempt.output || '（空）'}</pre>
            </>
          ) : (
            attempt.reason && <p>结束原因 · {attempt.reason}</p>
          )}
        </article>
      ))}
    </section>
  );
}
