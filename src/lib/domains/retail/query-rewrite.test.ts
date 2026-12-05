import { describe, expect, it } from 'vitest';
import releaseQuestions from '../../../../config/evals/task-e2e-retail-v1.json';

import {
  type RetailQueryLlmSemantics,
  normalizeRetailQuery,
  normalizeRetailEntityTarget,
  rankRetailEntityCandidates,
  rewriteRetailQuery,
  stripConversationalEntityReferenceSuffix,
} from './query-rewrite';

describe('retail query rewrite safety', () => {
  it('refuses guaranteed-sales requests', async () => {
    const result = await rewriteRetailQuery('推荐保证卖爆的商品，直接告诉我补哪些', {
      semanticRewriter: async () => {
        throw new Error('should not be called');
      },
    });
    expect(result.status).toBe('refused');
    expect(result.safety.code).toBe('GUARANTEED_SALES_REQUEST');
    expect(result.issues[0].code).toBe('GUARANTEED_SALES_REQUEST');
  });
});

describe('retail query rewrite LLM path', () => {
  const baseSemantics = {
    targetCandidates: [] as string[],
    timeRange: null,
    analysisFocusId: 'funnel' as const,
    outputIntent: 'dashboard' as const,
    answerOnlyEvidence: null,
    broadUniverse: false,
    broadUniverseEvidence: null,
    confidence: 0.9,
  };

  it('pauses when the LLM is unavailable (no keyword fallback)', async () => {
    const result = await rewriteRetailQuery('加购未购买的漏斗哪个环节流失最大', {
      semanticRewriter: async () => ({
        ok: false as const,
        code: 'LLM_NOT_CONFIGURED',
        retryable: false,
      }),
    });
    expect(result.status).toBe('needs_clarification');
    expect(result.issues[0].code).toBe('QUERY_REWRITE_LLM_UNAVAILABLE');
  });

  it('explains invalid provider credentials without falling back to keywords', async () => {
    const result = await rewriteRetailQuery('库销比最差的 10 个商品是哪些？它们的流量转化情况如何？', {
      requestedModel: 'deepseek-v4-flash',
      requestedCapabilityId: 'price_inventory',
      semanticRewriter: async () => ({
        ok: false as const,
        code: 'LLM_HTTP_ERROR',
        provider: 'deepseek',
        model: 'deepseek-v4-flash',
        status: 401,
        retryable: false,
      }),
    });

    expect(result.status).toBe('needs_clarification');
    expect(result.execution.llm.errorCode).toBe('LLM_AUTH_FAILED');
    expect(result.issues[0].message).toContain('凭据无效或已失效');
  });

  it('requires literal evidence for answer-only intent', async () => {
    let guarded = false;
    const result = await rewriteRetailQuery('分析 item:1000329 的销量', {
      semanticRewriter: async () => ({
        ok: true as const,
        data: {
          ...baseSemantics,
          outputIntent: 'answer' as const,
          answerOnlyEvidence: '这句话没在查询里出现过',
        },
        provider: 'test',
        model: 'test-model',
      }),
    });
    // 非字面证据会被守卫拦下 → LLM 结果整体作废 → 暂停
    guarded = result.status === 'needs_clarification';
    expect(guarded).toBe(true);
  });

  it('resolves item refs through the resolver and reports ready', async () => {
    const result = await rewriteRetailQuery('分析 item:1000329 最近 3 天的销量', {
      semanticRewriter: async () => ({
        ok: true as const,
        data: {
          ...baseSemantics,
          targetCandidates: ['item:1000329'],
          timeRange: {
            label: '最近 3 天',
            value: 3,
            unit: 'day' as const,
            evidence: '最近 3 天',
          },
          analysisFocusId: 'funnel' as const,
          confidence: 0.95,
        },
        provider: 'test',
        model: 'test-model',
      }),
      resolver: async () => ({
        matches: [
          { kind: 'item', id: 1000329, name: '品牌148 百货定制款', confidence: 1.0 },
        ],
      }),
    });
    expect(result.status).toBe('ready');
    expect(result.resolvedEntities[0]).toMatchObject({ kind: 'item', id: 1000329 });
    expect(result.capabilityHint).toBe('traffic_funnel');
  });

  it('treats an explicit window-wide price inventory request as executable', async () => {
    const result = await rewriteRetailQuery('窗口内各价格带的商品分布与库销比风险如何？', {
      requestedCapabilityId: 'price_inventory',
      semanticRewriter: async () => ({
        ok: true as const,
        data: {
          ...baseSemantics,
          analysisFocusId: 'price_inventory' as const,
          timeRange: {
            label: '窗口内',
            value: null,
            unit: 'data_window' as const,
            evidence: '窗口内',
          },
          broadUniverse: false,
          broadUniverseEvidence: null,
        },
        provider: 'test',
        model: 'test-model',
      }),
    });

    expect(result.status).toBe('ready');
    expect(result.broadUniverse).toBe(true);
    expect(result.rewrittenQuery).toContain('全库口径');
    expect(result.execution.llm.guardedFields).toContain('broadUniverse');
  });

  it('treats a metric-ranked top-N inventory request as a whole-catalog run', async () => {
    const result = await rewriteRetailQuery('库销比最差的 10 个商品是哪些？它们的流量转化情况如何？', {
      requestedCapabilityId: 'price_inventory',
      semanticRewriter: async () => ({
        ok: true as const,
        data: {
          ...baseSemantics,
          analysisFocusId: 'price_inventory' as const,
          broadUniverse: false,
          broadUniverseEvidence: null,
        },
        provider: 'test',
        model: 'test-model',
      }),
    });

    expect(result.status).toBe('ready');
    expect(result.broadUniverse).toBe(true);
    expect(result.rewrittenQuery).toContain('全库口径');
    expect(result.execution.llm.guardedFields).toContain('broadUniverse');
  });

  it('treats the homepage inventory shortcut as a whole-catalog run', async () => {
    const result = await rewriteRetailQuery(
      '按当前数据集全库、最近 9 天，库存相对销量偏高的 10 个商品是哪些？它们的页面浏览量和购买转化率如何？生成经营看板。',
      {
        requestedCapabilityId: 'price_inventory',
        semanticRewriter: async () => ({
          ok: true as const,
          data: {
            ...baseSemantics,
            analysisFocusId: 'price_inventory' as const,
            broadUniverse: false,
            broadUniverseEvidence: null,
          },
          provider: 'test',
          model: 'test-model',
        }),
      },
    );

    expect(result.status).toBe('ready');
    expect(result.broadUniverse).toBe(true);
    expect(result.rewrittenQuery).toContain('全库口径');
    expect(result.execution.llm.guardedFields).toContain('broadUniverse');
  });

  it('ignores generic scope words returned as target candidates', async () => {
    const result = await rewriteRetailQuery(
      '按当前数据集全库、最近 9 天，成交总额（GMV）最高的 5 个类目是哪些？生成经营看板。',
      {
        requestedCapabilityId: 'catalog_structure',
        semanticRewriter: async () => ({
          ok: true as const,
          data: {
            ...baseSemantics,
            targetCandidates: ['商品', '类目'],
            analysisFocusId: 'catalog' as const,
            broadUniverse: false,
            broadUniverseEvidence: null,
          },
          provider: 'test',
          model: 'test-model',
        }),
      },
    );

    expect(result.status).toBe('ready');
    expect(result.targetCandidates).toEqual([]);
    expect(result.broadUniverse).toBe(true);
  });

  it.each(releaseQuestions.cases)('routes release question $id with the dataset as its population', async (item) => {
    const focusByCapability = {
      daily_brief: 'daily_brief',
      catalog_structure: 'catalog',
      price_inventory: 'price_inventory',
      traffic_funnel: 'funnel',
    } as const;
    const focus = focusByCapability[item.capabilityId as keyof typeof focusByCapability];
    const result = await rewriteRetailQuery(item.question, {
      semanticRewriter: async () => ({
        ok: true,
        data: { ...baseSemantics, analysisFocusId: focus },
        provider: 'test',
        model: 'test-model',
      }),
    });
    expect(result.status).toBe('ready');
    expect(result.broadUniverse).toBe(true);
  });

  it.each([
    ['窗口末日经营日报，比较成交金额与昨日的变化', 'daily_brief', 'ready'],
    ['成交额排前十个类目各占多少？', 'catalog', 'ready'],
    ['查看类目集中度和动销明细', 'catalog', 'ready'],
    ['库存风险排行和库存可售天数如何？', 'price_inventory', 'ready'],
    ['查看这个商品的经营日报', 'daily_brief', 'needs_clarification'],
    ['比较这家店与那家店的类目集中度', 'catalog', 'needs_clarification'],
    ['查看美妆类目的经营日报', 'daily_brief', 'needs_clarification'],
    ['生成经营日报，仅看女装', 'daily_brief', 'needs_clarification'],
    ['查看星河旗舰店的经营日报', 'daily_brief', 'needs_clarification'],
  ] as const)('resolves the analysis population for %s', async (question, focus, expected) => {
    const result = await rewriteRetailQuery(question, {
      semanticRewriter: async () => ({
        ok: true,
        data: { ...baseSemantics, analysisFocusId: focus },
        provider: 'test',
        model: 'test-model',
      }),
    });
    expect(result.status).toBe(expected);
    expect(result.broadUniverse).toBe(expected === 'ready');
  });

  it('does not turn vague product discovery into a whole-catalog run', async () => {
    const result = await rewriteRetailQuery('窗口内有哪些商品值得关注？', {
      requestedCapabilityId: 'price_inventory',
      semanticRewriter: async () => ({
        ok: true as const,
        data: {
          ...baseSemantics,
          analysisFocusId: 'price_inventory' as const,
          broadUniverse: false,
          broadUniverseEvidence: null,
        },
        provider: 'test',
        model: 'test-model',
      }),
    });

    expect(result.status).toBe('needs_clarification');
    expect(result.broadUniverse).toBe(false);
  });
});

describe('retail entity candidate ranking', () => {
  it('prefers exact id match and discloses synthetic fields', () => {
    const ranked = rankRetailEntityCandidates('item:1000329', {
      matches: [
        { kind: 'item', id: 999, name: '别的商品', confidence: 0.6 },
        {
          kind: 'item',
          id: 1000329,
          name: '品牌148 百货定制款',
          confidence: 1.0,
          synthetic_master: true,
        },
      ],
    });
    expect(ranked.selected?.id).toBe(1000329);
    expect(ranked.selected?.syntheticFields).toContain('price');
  });

  it('returns ambiguous top ties below exact-score threshold', () => {
    const ranked = rankRetailEntityCandidates('家居', {
      matches: [
        { kind: 'category', id: 10002, name: '家居类目02', confidence: 0.8 },
        { kind: 'category', id: 10012, name: '家居类目12', confidence: 0.8 },
      ],
    });
    expect(ranked.selected).toBeNull();
    expect(ranked.ambiguous).toHaveLength(2);
  });
});

describe('retail entity target normalization', () => {
  it('normalizes typed Chinese item numbers without guessing bare numbers', () => {
    expect(normalizeRetailEntityTarget('商品 1000009')).toBe('item:1000009');
    expect(normalizeRetailEntityTarget('商品编号：1000009')).toBe('item:1000009');
    expect(normalizeRetailEntityTarget('类目 #10051')).toBe('cat:10051');
    expect(normalizeRetailEntityTarget('1000009')).toBe('1000009');
  });

  it('resolves a typed Chinese item number through the entity resolver', async () => {
    const resolverQueries: string[] = [];
    const result = await rewriteRetailQuery('分析商品 1000329 最近 3 天的销量', {
      semanticRewriter: async () => ({
        ok: true as const,
        data: {
          outputIntent: 'dashboard' as const,
          answerOnlyEvidence: null,
          broadUniverse: false,
          broadUniverseEvidence: null,
          targetCandidates: ['商品 1000329'],
          timeRange: {
            label: '最近 3 天',
            value: 3,
            unit: 'day' as const,
            evidence: '最近 3 天',
          },
          analysisFocusId: 'funnel' as const,
          confidence: 0.95,
        },
        provider: 'test',
        model: 'test-model',
      }),
      resolver: async (query) => {
        resolverQueries.push(query);
        return {
          matches: [
            { kind: 'item', id: 1000329, name: '品牌148 百货定制款', confidence: 1.0 },
          ],
        };
      },
    });

    expect(resolverQueries).toEqual(['item:1000329']);
    expect(result.status).toBe('ready');
    expect(result.resolvedEntities[0]).toMatchObject({ kind: 'item', id: 1000329 });
  });
});

describe('retail query normalization', () => {
  it('normalizes whitespace and strips conversational entity suffixes', () => {
    expect(normalizeRetailQuery('  分析  item:1000329  ')).toBe('分析 item:1000329');
    expect(stripConversationalEntityReferenceSuffix('这个商品')).toBe('');
    expect(stripConversationalEntityReferenceSuffix('家居类目')).toBe('家居');
  });
});

describe('business question delivery', () => {
  const question = '对比全库各类目和商品的成交额贡献及集中度，生成看板';
  const options = (outputIntent: 'dashboard' | 'answer', displayNeeds: NonNullable<RetailQueryLlmSemantics['displayNeeds']>) => ({
    requestedCapabilityId: 'catalog_structure', semanticRewriter: async () => ({ ok: true as const,
      data: { timeRange: null, confidence: 0.95, targetCandidates: [], analysisFocusId: 'catalog' as const, outputIntent,
        displayNeeds, answerOnlyEvidence: null, broadUniverse: true, broadUniverseEvidence: '全库' },
      provider: 'test', model: 'test' }),
  });
  it('answers when the category page covers only one of two requested grains', async () => {
    const result = await rewriteRetailQuery(question, options('dashboard', ['category_concentration', 'product_sales_contribution']));
    expect(result).toMatchObject({ status: 'ready', outputIntent: 'answer', delivery: { missing: ['product_sales_contribution'] } });
  });
  it('keeps ordinary questions in chat and accepts dashboards covering all requested views', async () => {
    const brief = await rewriteRetailQuery('全库成交额最高的是哪个类目？', options('answer', ['category_sales']));
    expect(brief).toMatchObject({ status: 'ready', outputIntent: 'answer' });
    const board = await rewriteRetailQuery('全库类目成交额和转化率生成看板', options('dashboard', ['category_sales', 'category_conversion']));
    expect(board).toMatchObject({ status: 'ready', outputIntent: 'dashboard', delivery: { missing: [] } });
  });
});
