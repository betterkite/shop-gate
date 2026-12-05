import { catalogFor } from '../connections/catalog';
import { agentReadBindings } from '../connections/store';
import { hasProjectFiles } from './registry';
export async function fileRunners(ws: string) {
  const bindings = await agentReadBindings(ws);
  const runners = catalogFor(ws).filter((t) => t.runner && hasProjectFiles(t.runner));
  return bindings.flatMap((b) => {
    const runner = runners.find((t) => t.item.id === b.catalogId)?.runner;
    return b.adapter === 'table-runner' && runner
      ? [{ id: b.id, name: b.name, kind: runner.kind, reports: runner.reports ?? [] }]
      : [];
  });
}
