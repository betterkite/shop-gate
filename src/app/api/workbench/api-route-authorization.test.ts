import fs from 'node:fs/promises';
import { globSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import ts from 'typescript';
import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { requireWorkbenchAccess, WorkbenchProblem, type WorkbenchMode } from '@/lib/workbench/access';

vi.mock('@/lib/auth/access', () => ({ getAuthSession: vi.fn() }));
vi.mock('@/lib/workbench/access', async original => ({
  ...await original<typeof import('@/lib/workbench/access')>(), requireWorkbenchAccess: vi.fn(),
}));
const callbackBoundary = vi.hoisted(() => vi.fn());
vi.mock('@/lib/workbench/inbound/receive', () => ({ receiveInboundCallback: callbackBoundary }));
const unexpectedDatabaseAccess = vi.hoisted(() => vi.fn((): never => {
  throw new Error('Route accessed the database before authorization');
}));
vi.mock('@/lib/db/client', () => ({ prisma: new Proxy({}, { get: unexpectedDatabaseAccess }) }));
afterEach(() => vi.unstubAllGlobals());

const ROOT = path.resolve(process.cwd());
const APP_API_ROOT = path.join(ROOT, 'src', 'app', 'api');
const PAGES_API_ROOT = path.join(ROOT, 'src', 'pages', 'api');

const PUBLIC_ROUTE_FILES = new Set([
  'src/app/api/health/route.ts',
  'src/app/api/ready/route.ts',
]);

const ROUTE_BOUNDARY = /\b(?:requireAction|requireAdminSession|requireAuthSession|toNextJsHandler)\s*\(/;
const ROUTE_HANDLER = /export\s+(?:async\s+)?function\s+(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b|export\s+default\s+(?:async\s+)?function\b/;

async function listSourceFiles(directory: string): Promise<string[]> {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) return listSourceFiles(absolute);
    return entry.isFile() && /\.[jt]sx?$/.test(entry.name) ? [absolute] : [];
  }));
  return nested.flat();
}

function relative(file: string): string {
  return path.relative(ROOT, file).replaceAll(path.sep, '/');
}

// A path alone never authorizes a handler. Follow the exact named import, its actual
// exported declaration, and calls in that declaration until reaching the canonical guard.
const httpMethod = /^(GET|POST|PATCH|PUT|DELETE|HEAD|OPTIONS)$/;
const workbenchSources = globSync('src/{lib/workbench,app/api/workbench}/**/*.{ts,tsx,js,jsx}', { cwd: ROOT })
  .map(file => file.replaceAll(path.sep, '/'))
  .filter(file => !file.endsWith('.d.ts') && !file.endsWith('.test.ts'));
function workbenchRoute(file: string) {
  return file.startsWith('src/app/api/workbench/') && /\/route\.[jt]sx?$/.test(file);
}
const routes = workbenchSources.filter(workbenchRoute).sort();
const program = ts.createProgram(workbenchSources, {
  baseUrl: ROOT,
  paths: { '@/*': ['src/*'] },
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  noResolve: true,
  noLib: true,
  allowJs: true,
  target: ts.ScriptTarget.Latest,
});
const checker = program.getTypeChecker();
function exportedSymbols(file: string) {
  const source = program.getSourceFile(file);
  const symbol = source && checker.getSymbolAtLocation(source);
  if (!symbol) throw new Error('Missing API module: ' + file);
  return checker.getExportsOfModule(symbol);
}
const sharedGuard = exportedSymbols('src/lib/workbench/access.ts').find(symbol => symbol.name === 'requireWorkbenchAccess');
if (!sharedGuard) throw new Error('Missing requireWorkbenchAccess export');

const callbackPath = 'src/app/api/workbench/inbound/callback/[id]/route.ts';
const serviceGuard = exportedSymbols('src/lib/workbench/inbound/receive.ts').find(s => s.name === 'receiveInboundCallback');
if (!serviceGuard) throw new Error('Missing inbound signature boundary');
const flowServiceMethods = new Map([
  ['src/app/api/workbench/flows/service/jobs/route.ts','POST'],
  ['src/app/api/workbench/flows/service/jobs/[jobId]/route.ts','GET'],
  ['src/app/api/workbench/flows/service/jobs/[jobId]/receipt/route.ts','POST'],
]);
const flowGuard=exportedSymbols('src/lib/workbench/flows/service-auth.ts').find(s=>s.name==='authorizeFlowServiceRequest');
if(!flowGuard) throw new Error('Missing flow service authorization boundary');

function callsBoundary(symbol: ts.Symbol, visited = new Set<ts.Symbol>(), required = sharedGuard): boolean {
  // Alias resolution also handles relative imports, renamed imports and re-exports.
  const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  if (target === required) return true;
  if (visited.has(target)) return false;
  visited.add(target);
  const definition = target.valueDeclaration;
  if (!definition) return false;
  const fn = ts.isVariableDeclaration(definition) ? definition.initializer : definition;
  // A handler may directly export an imported function, e.g. export const GET = listBuilds.
  if (fn && ts.isIdentifier(fn)) {
    const implementation = checker.getSymbolAtLocation(fn);
    return !!implementation && callsBoundary(implementation, visited, required);
  }
  if (!fn || !(ts.isFunctionDeclaration(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) || !fn.body) return false;
  function visit(node: ts.Node): boolean {
    if (ts.isFunctionDeclaration(node)) return false; // Follow local helpers from their call sites.
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const callee = checker.getSymbolAtLocation(node.expression);
      if (callee && callsBoundary(callee, visited, required)) return true;
    }
    return ts.forEachChild(node, child => visit(child) || undefined) === true;
  }
  return visit(fn.body);
}

const methodsByRoute = new Map(
  routes.map(file => [file, exportedSymbols(file).filter(s => httpMethod.test(s.name))]),
);
type Probe = { modes: WorkbenchMode[]; params?: Record<string, string>; query?: string; body?: object; workspace?: string | null };
function probes(file: string, method: string): Probe[] {
  const route = file.slice('src/app/api/workbench/'.length);
  const key = method + ' ' + route;
  const id = '01234567-89ab-4def-8123-456789abcdef';
  const project = '&project_id=verify-team';
  if (file === callbackPath || flowServiceMethods.get(file)===method) return [];
  if (key === 'GET knowledge-sync/route.ts' || key === 'POST knowledge-sync/route.ts') return [{modes:['read']}]; // Wiki management is checked after session authorization.
  if (key === 'GET model-connections/route.ts') return [
    { modes: ['edit'] }, { modes: ['read'], query: '&choices=1' },
    { modes: ['edit'], query: '&defaults=1' }, { modes: ['edit'], query: '&choices=1&defaults=1' },
  ];
  if (key === 'POST model-connections/route.ts') return [
    { modes: ['edit'] }, { modes: ['edit'], query: '&defaults=1',
      body: { revision: 0, compression: 'off', image: null, text: null } },
  ];
  if (key === 'GET navigation/route.ts') return [{ modes: ['read'] }, { modes: ['read'], workspace: null }];
  if (key === 'GET device-notifications/route.ts') return [{ modes: ['read'] }, { modes: ['read'], workspace: null }];
  if (key === 'POST device-notifications/route.ts') {
    const endpoint = 'https://fcm.googleapis.com/fcm/send/permission-probe';
    return [
      { modes: ['read'], workspace: null, body: { action: 'status', endpoint } },
      ...['status', 'enable', 'disable', 'pending', 'ack'].map((action): Probe => ({
        modes: ['read'], body: { action, endpoint, ...(action === 'ack' && { ids: ['1'] }) },
      })),
    ];
  }
  if (key === 'GET environments/settings/route.ts') return [
    { modes: ['read'] }, { modes: ['read'], query: '&chat_id=' + id },
  ];
  if (key === 'POST environments/settings/route.ts') return [
    { modes: ['edit'], body: { id, revision: 0 } }, { modes: ['edit'], body: { id: null, revision: 1 } },
  ];
  if (key === 'POST connections/rules/route.ts') return [
    { modes: ['edit'], body: { action: 'save', agentId: 'agent', connectionId: id, before: 'review', after: 'data', revision: 0 } },
    { modes: ['edit'], body: { action: 'approve', id, input: 'sku=A' } },
    { modes: ['edit'], body: { action: 'reject', id } },
  ];
  if (key === 'GET studio/builds/route.ts') return [{ modes: ['read'], query: '&appId=' + id }];
  if (key === 'POST studio/builds/route.ts') {
    const build = { appId: id, requestId: id, base: 1, paths: ['index.html'], instruction: '更新标题', model: null };
    // Team access resolves actual project membership before the next guard. Personal access reaches both directly.
    return [
      { modes: ['run'], body: build },
      { modes: ['run', 'edit'], workspace: 'account:verify-member', body: build },
      { modes: ['run', 'edit'], workspace: 'account:verify-member', body: { action: 'resume', appId: id, requestId: id } },
    ];
  }
  if (key === 'POST governance/images/route.ts') return [
    { modes: ['edit'], body: { id } },
    { modes: ['edit'], body: { action: 'settle', id, actualCents: 10, billLine: 'line-1', evidence: 'fixture bill' } },
  ];
  if (key === 'GET flows/runs/[runId]/route.ts') return [{ modes: ['read'] }, { modes: ['read'], query: '&node_id=probe' }];
  if (key === 'POST environments/route.ts') return [
    { modes: ['run'], body: { id, requestId: id, command: { action: 'list' } } },
    { modes: ['run'], body: { requestId: id, command: { action: 'list' } } },
    { modes: ['run'], body: { action: 'stop', instanceId: id } },
  ];
  if (key === 'GET studio/files/route.ts') return [{modes:['read'],query:project}];
  if (key === 'GET library/skill-options/route.ts') return [{modes:['read']}];
  if (key === 'GET library/skill-candidates/route.ts')
    return [{modes:['edit']}];
  if (key === 'POST chat/events/route.ts') return [{modes:['run'],query:'&chat_id='+id+'&turn_id='+id}];
  if (key === 'POST hooks/todos/[id]/route.ts') return [{modes:['read']}];
  if (key === 'GET chat/handoffs/route.ts') return [{modes:['read']},{modes:['deliver'],query:'&view=choices&chat_id='+id}];
  if (key === 'POST chat/handoffs/route.ts') return [
    {modes:['read','run'],body:{action:'accept',id}},
    {modes:['read','read'],body:{action:'revoke',id}},
    {modes:['read','deliver'],body:{action:'send',id,chatId:id,recipientId:'recipient',goal:'检查销量',nextStep:'打开报告',acceptance:'核对来源',days:1,evidenceHash:'1'.repeat(64),pins:[]}},
  ];
  if (key === 'GET chat/memory/route.ts') return [{modes:['read'],query:'&chat_id='+id}];
  if (key === 'POST chat/memory/route.ts') return [
    {modes:['read','run'],query:'&chat_id='+id,body:{action:'toggle',enabled:true}},
    {modes:['read'],query:'&chat_id='+id,body:{action:'toggle',enabled:false}},
  ];
  if (key === 'POST studio/route.ts') return [
    {modes:['read','edit'],body:{action:'create',id,title:'示例项目',source:{kind:'template',template:'blank'}}},
    {modes:['read','deliver'],body:{action:'publish',id,version:1,previous:null}},
  ];
  if (key === 'POST library/skill-sharing/route.ts') return [
    {modes:['edit']},
    {modes:['edit','deliver'],body:{action:'share',target:'receiving-team',skillId:'skill-example',version:1,digest:'1'.repeat(64)}},
  ];
  if (key === 'GET evaluations/chat-samples/route.ts')
    return [
      { modes: ['edit'] },
      { modes: ['edit'], query: '&turn_id=' + id + '&include_context=0' },
      { modes: ['edit'], query: '&turn_id=' + id + '&include_context=1' },
    ];
  if (['GET agents/documents/route.ts', 'GET agents/tool-connections/route.ts', 'GET library/skill-sharing/route.ts'].includes(key))
    return [{modes:['edit']}];
  if (['GET knowledge-sync/directory/route.ts','GET knowledge-sync/query/route.ts','GET knowledge-sync/source/route.ts',
    'POST chat/files/route.ts','DELETE chat/files/[id]/route.ts','POST images/plans/[id]/confirm/route.ts','POST images/plans/[id]/reconcile/route.ts',
    'POST flows/jobs/route.ts','POST flows/jobs/[jobId]/receipt/route.ts','POST flows/jobs/canvases/route.ts'].includes(key))
    return [{modes:['run']}];
  if (key === 'POST inbound/route.ts' || key === 'POST chat/controls/route.ts') return [{modes:['read']}];
  if (key === 'GET projects/route.ts') return [{ modes: ['read'] }, { modes: ['read'], query: project }];
  if (key === 'GET projects/handoffs/route.ts')
    return [
      { modes: ['read'], query: project },
      { modes: ['read'], query: project + '&id=' + id },
    ];
  if (key === 'POST projects/handoffs/route.ts')
    return [
      { modes: ['deliver'], query: project, body: { action: 'revoke', id } },
      {
        modes: ['deliver'],
        query: project,
        body: { action: 'create', id, item_id: id, version: 1, recipient: 'member', days: 1 },
      },
    ];
  if (key === 'GET projects/artifact/route.ts')
    return [{ modes: ['read'], query: project + '&index=0&revision=receipt_' + id }];
  if (key === 'GET projects/preview/route.ts')
    return [{ modes: ['read'], query: project + '&revision=receipt_' + id }];
  if (key === 'POST connections/[id]/[action]/route.ts') {
    return ['read', 'discover', 'deliver'].map(action => ({
      modes: [action === 'deliver' ? 'deliver' : 'run'],
      params: { action },
    }));
  }
  if (key === 'POST automation/route.ts')
    return [
      {
        modes: ['edit', 'run', 'deliver'],
        body: {
          name: '测试',
          flow_id: 'flow',
          version: 1,
          input: '',
          connection_id: 'bound',
          schedule: { kind: 'interval', timezone: 'UTC', minutes: 5 },
        },
      },
    ];
  if (key === 'POST automation/[planId]/route.ts')
    return [
      { modes: ['read', 'edit'], body: { action: 'pause' } },
      { modes: ['read', 'run'], body: { action: 'run', request_id: '01234567-89ab-4def-8123-456789abcdef' } },
    ];
  if (
    [
      'POST chat/route.ts',
      'POST evaluations/[suiteId]/runs/route.ts',
      'POST agents/[agentId]/releases/[version]/test/route.ts',
      'POST flows/[flowId]/runs/route.ts',
      'POST flows/runs/[runId]/actions/route.ts',
    ].includes(key)
  )
    return [{ modes: ['run'] }];
  if (method === 'GET' && route.startsWith('library/'))
    return [{ modes: ['read'] }, { modes: ['edit'], query: '&drafts=1' }];
  return [{ modes: [method === 'GET' || method === 'HEAD' || method === 'OPTIONS' ? 'read' : 'edit'] }];
}
const workbenchCases = [...methodsByRoute].flatMap(([file, symbols]) =>
  symbols.flatMap(({ name: method }) => probes(file, method).map(probe => ({ file, method, ...probe }))),
);
describe('workbench request boundaries', () => {
  it.each([...flowServiceMethods])('%s %s refuses a missing service credential before database access',async(file,method)=>{
    const handlers=await import(pathToFileURL(path.join(ROOT,file)).href);
    const pathname=file.slice('src/app'.length).replace('/route.ts','').replace('[jobId]','01234567-89ab-4def-8123-456789abcdef');
    const response=await handlers[method](new NextRequest('http://localhost'+pathname,{method}));
    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe('FLOW_SERVICE_DENIED');
    expect(unexpectedDatabaseAccess).not.toHaveBeenCalled();
  });
  it.each(['GET','POST'] as const)('%s enterprise callback enforces its signed provider boundary', async method => {
    const id='01234567-89ab-4def-8123-456789abcdef';
    const request=new NextRequest('http://localhost/api/workbench/inbound/callback/'+id,{method});
    callbackBoundary.mockReset().mockRejectedValue(new WorkbenchProblem(403,'provider signature denied'));
    const route=await import('./inbound/callback/[id]/route');
    const response=await route[method](request,{params:Promise.resolve({id})});
    expect(callbackBoundary).toHaveBeenCalledExactlyOnceWith(request,id);
    expect(response.status).toBe(403);
    expect(await response.text()).toContain('provider signature denied');
    expect(unexpectedDatabaseAccess).not.toHaveBeenCalled();
  });
  it.each(workbenchCases)(
    '$method $file requires $modes',
    async ({ file, method, modes, query, params, body, workspace = 'verify-team' }) => {
      const outbound = vi.fn((): never => {
        throw new Error('Unexpected network request');
      });
      vi.stubGlobal('fetch', outbound);
      const handlers = await import(/* @vite-ignore */ pathToFileURL(path.join(ROOT, file)).href);
      expect(
        Object.keys(handlers)
          .filter(name => httpMethod.test(name))
          .sort(),
      ).toEqual(
        methodsByRoute
          .get(file)!
          .map(handler => handler.name)
          .sort(),
      );
      const personal = file === 'src/app/api/workbench/spaces/route.ts' ||
        file === 'src/app/api/workbench/device-notifications/route.ts';
      const requested = personal ? undefined : workspace;
      const fixture = { workspaceId: requested ?? 'account:verify-member', actorId: 'verify-member', sessionId: 'verify-session' };
      const guard = vi.mocked(requireWorkbenchAccess);
      // Deny each guard in turn, so a staged write must stop at every relevant capability.
      for (let index = 0; index < modes.length; index++) {
        guard.mockReset().mockRejectedValue(new WorkbenchProblem(403, 'permission probe denied'));
        for (let i = 0; i < index; i++) guard.mockResolvedValueOnce(fixture);
        const routeParams: Record<string, string> = { ...params };
        const pathname = file
          .slice('src/app'.length)
          .replace(/\/route\.[jt]sx?$/, '')
          .replace(/\[([^\]]+)\]/g, (_, key: string) => {
            return (routeParams[key] ??= key === 'version' ? '1' : '01234567-89ab-4def-8123-456789abcdef');
          });
        const url = new URL(pathname, 'http://localhost');
        if (workspace !== null) url.searchParams.set('workspace_id', workspace);
        for (const [key, value] of new URLSearchParams(query)) url.searchParams.append(key, value);
        const request = new NextRequest(url, {
          method,
          headers: { 'Content-Type': 'application/json', origin: 'http://localhost' },
          ...(method !== 'GET' && method !== 'HEAD' && { body: JSON.stringify(body ?? {}) }),
        });
        const response = await handlers[method](request, { params: Promise.resolve(routeParams) });
        expect(guard.mock.calls).toEqual(
          modes.slice(0, index + 1).map(mode => [request.headers, requested, mode]),
        );
        for (const [headers] of guard.mock.calls) expect(headers).toBe(request.headers);
        expect(response.status).toBe(403);
        expect(await response.text()).toContain('permission probe denied');
        expect(unexpectedDatabaseAccess).not.toHaveBeenCalled();
        expect(outbound).not.toHaveBeenCalled();
      }
    },
  );
});

describe('API route authorization coverage', () => {
  it('keeps every concrete API/WS handler behind an explicit service-side boundary', async () => {
    const files = [
      ...(await listSourceFiles(APP_API_ROOT)),
      ...(await listSourceFiles(PAGES_API_ROOT)),
    ];
    const missing: string[] = [];

    for (const file of files) {
      const route = relative(file);
      if (workbenchRoute(route)) {
        const handlers = methodsByRoute.get(route) ?? [];
        expect(handlers.length, route).toBeGreaterThan(0);
        for (const handler of handlers) {
          const guard = route===callbackPath?serviceGuard:flowServiceMethods.get(route)===handler.name?flowGuard:sharedGuard;
          if (!callsBoundary(handler,new Set(),guard)) missing.push(handler.name + ' ' + route);
        }
        continue;
      }
      const source = await fs.readFile(file, 'utf8');
      if (!ROUTE_HANDLER.test(source)) continue;
      if (PUBLIC_ROUTE_FILES.has(route)) continue;
      if (route === 'src/app/api/internal/bi/job-authorization/route.ts') {
        // An exact private service boundary, not an expansion of public allowlist.
        expect(source).toMatch(/\brequireBiJobAuthorization\s*\(request.headers\)/);
      } else if (!ROUTE_BOUNDARY.test(source)) missing.push(route);
    }

    expect(missing).toEqual([]);
  });

  it('keeps the public route allowlist minimal and intentional', async () => {
    await expect(Promise.all(
      [...PUBLIC_ROUTE_FILES].map((file) => fs.access(path.join(ROOT, file))),
    )).resolves.toBeDefined();
    expect([...PUBLIC_ROUTE_FILES]).toEqual([
      'src/app/api/health/route.ts',
      'src/app/api/ready/route.ts',
    ]);
  });

  it('maps high-risk global and cross-project routes to catalogued capabilities', async () => {
    const expectedActions: Record<string, string[]> = {
      'src/app/api/bi/datasets/route.ts': ['commerce.data.read', 'commerce.operation.manage'],
      'src/app/api/bi/datasets/[dataset_id]/route.ts': ['commerce.data.read'],
      'src/app/api/bi/query/route.ts': ['commerce.data.read'],
      'src/app/api/bi/overview/route.ts': ['commerce.data.read'],
      'src/app/api/bi/references/route.ts': ['commerce.data.read'],
      'src/app/api/bi/evidence/route.ts': ['commerce.data.read'],
      'src/app/api/bi/mappings/preview/route.ts': ['commerce.operation.manage'],
      'src/app/api/bi/mappings/confirm/route.ts': ['commerce.operation.manage'],
      'src/app/api/bi/targets/preview/route.ts': ['commerce.operation.manage'],
      'src/app/api/bi/targets/confirm/route.ts': ['commerce.operation.manage'],
      'src/app/api/bi/catalog/route.ts': ['commerce.data.read'],
      'src/app/api/bi/templates/[resource]/route.ts': ['commerce.data.read'],
      'src/app/api/bi/jobs/route.ts': ['commerce.data.read'],
      'src/app/api/bi/jobs/[job_id]/route.ts': ['commerce.data.read'],
      'src/app/api/bi/jobs/[job_id]/[action]/route.ts': ['commerce.data.read'],
      'src/app/api/bi/jobs/[job_id]/files/[resource]/route.ts': ['commerce.data.read'],
      'src/app/api/bi/batches/route.ts': ['commerce.data.read'],
      'src/app/api/bi/batches/[batch_id]/route.ts': ['commerce.data.read'],
      'src/app/api/bi/batches/[batch_id]/errors/route.ts': ['commerce.data.read'],
      'src/app/api/evals/route.ts': [
        'platform.observability.read',
        'platform.settings.manage',
      ],
      'src/app/api/evals/runs/[runId]/route.ts': ['platform.observability.read'],
      'src/app/api/github/check-repo/[repo_name]/route.ts': ['platform.tokens.manage'],
      'src/app/api/github/create-repo/route.ts': ['platform.tokens.manage'],
      'src/app/api/infrastructure/health/route.ts': ['platform.observability.read'],
      'src/app/api/infrastructure/service-catalog/route.ts': ['platform.observability.read'],
      'src/app/api/ops/platform/route.ts': ['platform.observability.read'],
      'src/app/api/workspaces/health/route.ts': ['platform.observability.read'],
      'src/app/api/workspaces/trace/route.ts': ['platform.observability.read'],
      'src/app/api/settings/cli-status/route.ts': ['commerce.data.read'],
      'src/app/api/settings/global/route.ts': ['commerce.data.read', 'platform.settings.manage'],
      'src/app/api/skills/[skillId]/package/route.ts': ['commerce.data.read'],
      'src/app/api/skills/route.ts': ['commerce.data.read', 'platform.settings.manage'],
      'src/app/api/tokens/route.ts': ['platform.tokens.manage'],
      'src/app/api/tokens/[...segments]/route.ts': ['platform.tokens.manage'],
      'src/app/api/supabase/create-project/route.ts': ['project.services.manage'],
      'src/app/api/supabase/organizations/route.ts': ['platform.tokens.manage'],
      'src/app/api/supabase/projects/[supabase_project_id]/route.ts': [
        'platform.tokens.manage',
      ],
      'src/app/api/supabase/projects/[supabase_project_id]/api-keys/route.ts': [
        'platform.tokens.manage',
      ],
      'src/app/api/vercel/check-project/[name]/route.ts': ['platform.tokens.manage'],
      'src/pages/api/ws/[projectId].ts': ['project.read'],
    };

    for (const [file, actions] of Object.entries(expectedActions)) {
      const source = await fs.readFile(path.join(ROOT, file), 'utf8');
      for (const action of actions) {
        expect(source, `${file} must enforce ${action}`).toContain(`action: '${action}'`);
      }
    }
  });

  it('marks sensitive authenticated payloads as non-cacheable', async () => {
    const sensitiveRoutes = [
      'src/app/api/account/sessions/route.ts',
      'src/app/api/account/memory/route.ts',
      'src/app/api/account/memory/preferences/[record_id]/corrections/route.ts',
      'src/app/api/account/memory/preferences/[record_id]/revisions/route.ts',
      'src/app/api/account/usage/route.ts',
      'src/app/api/admin/audit/route.ts',
      'src/app/api/admin/users/route.ts',
      'src/app/api/admin/users/[user_id]/access/route.ts',
      'src/app/api/assets/[project_id]/[filename]/route.ts',
      'src/app/api/env/[project_id]/route.ts',
      'src/app/api/env/[project_id]/conflicts/route.ts',
      'src/app/api/evals/route.ts',
      'src/app/api/evals/runs/[runId]/route.ts',
      'src/app/api/projects/[project_id]/artifact/route.ts',
      'src/app/api/supabase/projects/[supabase_project_id]/api-keys/route.ts',
      'src/app/api/tokens/[...segments]/route.ts',
      'src/app/api/workspaces/trace/route.ts',
    ];

    for (const file of sensitiveRoutes) {
      const source = await fs.readFile(path.join(ROOT, file), 'utf8');
      expect(source, `${file} must disable response caching`).toMatch(
        /Cache-Control['"],\s*['"][^'"]*no-store/,
      );
    }
  });
});
