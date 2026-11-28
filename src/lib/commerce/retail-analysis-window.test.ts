import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RetailRunPlan } from '@/lib/domains/retail/workspace';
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
