import { agentRoute, pageOffset } from '@/lib/workbench/agents/http';
import { listDocuments } from '@/lib/workbench/library/document-bindings/store';

export function GET(request: Request) {
  return agentRoute(request, 'edit', (scope, query) =>
    listDocuments(scope.workspaceId, pageOffset(query.get('offset'))),
  );
}
