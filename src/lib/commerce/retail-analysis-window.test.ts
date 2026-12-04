import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RetailRunPlan } from '@/lib/domains/retail/workspace';
import { missingRetailDashboardData } from '@/lib/domains/retail/agent-tools/dashboard-spec';
import { prefetchRetailDataForRunPlan } from './retail-data-prefetch';
import { resolveRetailAnalysisWindow } from './retail-analysis-window';

const available = { start: '2017-11-04', end: '2017-12-03' };
const selected = { start: '2017-11-25', end: '2017-12-03' };
const projects: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(projects.splice(0).map(project => fs.rm(project, { recursive: true, force: true })));
});

describe('expanded commerce analysis dates', () => {
  it('resolves a saved window, a relative period, and explicit calendar dates', () => {
    const plan = { timeRange: '数据窗口内最近 9 天', window: null };
    expect(resolveRetailAnalysisWindow(plan, available)).toEqual(selected);
    expect(resolveRetailAnalysisWindow({ ...plan, window: selected }, available)).toEqual(selected);
    function dates(label: string) {
      const queryRewrite = { timeRange: { unit: 'date_range', label } } as RetailRunPlan['queryRewrite'];
      return resolveRetailAnalysisWindow({ ...plan, queryRewrite }, available);
    }
    expect(dates('2017年11月25日至2017年12月3日')).toEqual(selected);
    expect(() => dates('2017-11-31')).toThrow();
    expect(() => dates('2017-12-03 至 2017-12-01')).toThrow();
  });

  it('recognizes real inventory rows and plain-language actions from the price and inventory template', () => {
    const item = { price: 10, stock: 20, sold: 0, views: 8, sell_through_ratio: null, buy_conversion: 0 };
    const overview = { kpis: Array.from({ length: 6 }, () => ({ value: 1 })), daily: [{}, {}],
      actions: ['核对这件商品的销量', '检查浏览后的购买情况'] };
    const data = { datasets: { inventoryRisk: { items: [item] }, biOverview: overview } };
    expect(missingRetailDashboardData('price-inventory', data)).toEqual([]);
    expect(missingRetailDashboardData('price-inventory', { datasets: { ...data.datasets,
      biOverview: { ...overview, actions: [] } } })).toHaveLength(1);
  });

  it('uses only the chosen dataset and falls back to a scoped answer before rendering', async () => {
    const projectPath = await fs.mkdtemp(path.join(os.tmpdir(), 'shopgate-data-fallback-'));
    projects.push(projectPath);
    const paths: string[] = [];
    vi.stubGlobal('fetch', async (input: URL) => {
      const url = new URL(input);
      paths.push(url.pathname);
      expect(url.searchParams.get('dataset_id')).toBe('new-store');
      if (url.pathname.endsWith('/meta')) return Response.json({
        first_event_ts: available.start, last_event_ts: available.end,
      });
      expect(url.pathname).toBe('/api/v1/commerce/analytics/trend');
      expect(url.searchParams.get('start')).toBe(selected.start);
      expect(url.searchParams.get('end')).toBe(selected.end);
      return Response.json({ dataset_id: 'new-store', window: selected, rows: [], stages: [] });
    });
    const plan = { status: 'planned', runId: 'test-named', datasetId: 'new-store', capabilityId: 'daily_brief',
      question: '最近九天的经营日报', entities: [], dataRequirements: [], plannedEntities: { categoryIds: [], itemIds: [] },
      visualization: { required: true, templateId: 'daily-brief' }, expectedArtifacts: ['app/page.tsx', 'evidence/sources.json'],
      timeRange: '最近 9 天', queryRewrite: { status: 'ready', outputIntent: 'dashboard', rewrittenQuery: '输出方式：生成可验证看板',
        targetCandidates: [], resolvedEntities: [], issues: [], analysisFocus: { id: 'daily_brief', label: '经营日报' } },
    } as unknown as RetailRunPlan;
    const result = await prefetchRetailDataForRunPlan({ projectPath, plan });
    expect(paths).toContain('/api/v1/commerce/meta');
    expect(result.fallbackPlan).toMatchObject({ window: selected, visualization: { required: false },
      queryRewrite: { outputIntent: 'answer' }, expectedArtifacts: ['evidence/sources.json'] });
    const task = JSON.parse(await fs.readFile(path.join(projectPath, '.data-agent/task.json'), 'utf8'));
    expect(task.output).toBe('answer');
    expect(task.objective).toContain('经营汇总');
    expect(result.datasetKeys).not.toContain('categories');
  });

  it('records the same dates in all expanded requests and rejects mismatched response ranges', async () => {
    const projectPath = await fs.mkdtemp(path.join(os.tmpdir(), 'shopgate-date-evidence-'));
    projects.push(projectPath);
    const expanded: string[] = [];
    vi.stubGlobal('fetch', async (input: URL) => {
      const url = new URL(input);
      if (url.pathname.endsWith('/meta')) {
        return Response.json({ first_event_ts: available.start, last_event_ts: available.end });
      }
      if (url.pathname.includes('/analytics/')) {
        expect(url.searchParams.get('start')).toBe(selected.start);
        expect(url.searchParams.get('end')).toBe(selected.end);
        expanded.push(url.pathname);
        return Response.json({ analysis_window: url.pathname.endsWith('/profit') ? available : selected });
      }
      return Response.json({ rows: [] });
    });
    const plan = {
      runId: 'check-dates', status: 'planned', question: '查看库存和利润',
      capabilityId: 'price_inventory', window: selected, visualization: { templateId: 'analytics-bi' },
      dataRequirements: [], plannedEntities: { categoryIds: [], itemIds: [] },
    } as unknown as RetailRunPlan;
    const result = await prefetchRetailDataForRunPlan({ projectPath, plan });
    expect(expanded).toHaveLength(8);
    expect(result.datasetKeys).toContain('analyticsElasticity');
    expect(result.datasetKeys).not.toContain('analyticsProfit');
    expect(result.warnings?.some(w => w.includes('日期'))).toBe(true);
    const evidence = JSON.parse(await fs.readFile(path.join(projectPath, 'evidence/sources.json'), 'utf8'));
    const sources = evidence.sources.filter((s: { source: string }) => expanded.includes(s.source));
    expect(sources).toHaveLength(8);
    for (const source of sources) {
      const query = new URL(source.endpoint, 'http://localhost').searchParams;
      expect(query.get('start')).toBe(selected.start);
      expect(query.get('end')).toBe(selected.end);
    }
  });
});
