import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { Report } from '@/lib/workbench/evaluations/contracts';
import { RunReport } from './report';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
it('presents pinned labels, original inputs, scores, explicit failures and output differences in Chinese', () => {
  const releases = [1, 2].map(version => ({ agentId: 'agent', version, name: '补货', label: '补货 · v' + version }));
  const sample = { title: '仓库样本', instruction: '读取材料', context: '库存五件', checks: [{ kind: 'equals' as const, value: '五件' }] };
  const initial: Report = { id: 'run', suiteId: 'suite', revision: 4, createdAt: new Date(),
    snapshot: { scorer: 'literal-v1', suite: { name: '库存检查', agentId: 'agent', baselineVersion: 1, cases: [sample, sample] }, releases, maxModelTurns: 4 },
    cells: [
      { ordinal: 0, state: 'scored', score: 0, output: '三件', checks: [false], failure: null,
        recordedTokens: 12, calls: [{ model: 'primary-1', stage: 'execution', turn: 1, attempt: 1, usageSource: 'provider', inputTokens: 10, outputTokens: 2, cachedInputTokens: 0 }] },
      { ordinal: 1, state: 'scored', score: 100, output: '五件', checks: [true], failure: null,
        calls: [{ model: 'backup-2', reportedModel: 'wire-2', stage: 'execution', turn: 1, attempt: 2, usageSource: 'estimated', inputTokens: 13, outputTokens: 4 }] },
      { ordinal: 2, state: 'error', score: null, output: null, checks: null, failure: '配额不足', calls: [{ model: 'primary-1', stage: 'planning', turn: 1, attempt: 1 }] },
      { ordinal: 3, state: 'scored', score: 100, output: '五件', checks: [true], failure: null },
    ] };
  const html = renderToStaticMarkup(createElement(RunReport, { workspaceId: 'team', initial }));
  for (const text of ['补货 · v1', '补货 · v2', '库存五件', '配额不足', '对照得分变化 +100 分', '基准片段', '已处理 4/4 项', 'primary-1', 'backup-2', '适配器响应模型 wire-2', '缓存命中 0', '用量未知', '失败原因', '用量来源 服务商回报', '用量来源 估算', '响应模型未知']) expect(html).toContain(text);
});
