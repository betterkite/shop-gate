import { ArrowRight, Bot, Cable, FileText, UserRoundCheck } from 'lucide-react';
import type { FlowNode, NodeProgress } from '@/lib/workbench/flows/types';
import { kinds, states } from './view';

const icons = { agent: Bot, connector: Cable, artifact: FileText, review: UserRoundCheck };

function groupByDependency(nodes: FlowNode[]) {
  const done = new Set<string>();
  const groups: FlowNode[][] = [];
  let pending = nodes;
  while (pending.length) {
    const ready = pending.filter((node) => node.dependsOn.every((id) => done.has(id)));
    if (!ready.length) break;
    groups.push(ready);
    for (const node of ready) done.add(node.id);
    pending = pending.filter((node) => !done.has(node.id));
  }
  return { groups, pending };
}

export function FlowMap({ nodes, progress }: { nodes: FlowNode[]; progress?: NodeProgress[] }) {
  const { groups, pending } = groupByDependency(nodes);
  if (!nodes.length) return null;
  return (
    <section aria-label="流程顺序" className="min-w-0 rounded-xl border bg-muted/30 p-3">
      <h3 className="mb-3 text-sm font-semibold">流程顺序</h3>
      {groups.some(group => group.length > 1) && <p className="mb-2 text-xs text-muted-foreground">
        就绪的独立步骤可并行执行。每个步骤将在自己的全部依赖完成后接收结果。
      </p>}
      <div className="flex max-w-full gap-2 overflow-x-auto pb-2">
        {groups.map((group, i) => (
          <div className="flex shrink-0 items-center gap-2" key={group[0].id}>
            {i > 0 && <ArrowRight size={16} className="text-muted-foreground" aria-hidden />}
            <div className="grid w-40 gap-2">
              {group.map((node) => {
                const Icon = icons[node.kind];
                const status = progress?.find((row) => row.id === node.id)?.status;
                const sources = node.dependsOn
                  .map((id) => nodes.find((n) => n.id === id)?.name)
                  .filter(Boolean);
                return (
                  <button
                    type="button"
                    key={node.id}
                    aria-label={'查看步骤 ' + node.name}
                    onClick={() => {
                      const detail = document.getElementById('flow-node-' + node.id);
                      if (detail instanceof HTMLDetailsElement) detail.open = true;
                      detail?.focus({ preventScroll: true });
                      detail?.scrollIntoView({ block: 'nearest' });
                    }}
                    className="rounded-lg border bg-card p-2.5 text-left text-xs hover:border-primary focus-visible:outline-primary"
                  >
                    <span className="flex items-center gap-1.5 text-muted-foreground">
                      <Icon size={14} aria-hidden />
                      {kinds[node.kind]}
                    </span>
                    <strong className="my-1 block break-words text-sm">{node.name || '未命名步骤'}</strong>
                    <span className="block break-words text-muted-foreground">
                      {sources.length ? '接收：' + sources.join('、') : '使用任务输入'}
                    </span>
                    {status && <span className="mt-1 block text-primary">{states[status]}</span>}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
      {!!pending.length && (
        <p role="status" className="mt-2 text-sm text-destructive">
          请检查这些步骤的依赖关系：{pending.map((n) => n.name).join('、')}。
        </p>
      )}
    </section>
  );
}
