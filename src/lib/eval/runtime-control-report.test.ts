import { describe, expect, it, vi } from 'vitest';
import { requiredControls, verifyRuntimeControls } from '../../../scripts/checks/runtime-control-cases';

function completeReport() {
  return { testResults: Object.entries(requiredControls).map(([name, titles]) => ({
    name, assertionResults: titles.map((title: string) => ({ title, status: 'passed' })),
  })) };
}

describe('Agent runtime control evidence', () => {
  it('requires a passing result for every named control in its own file', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(() => verifyRuntimeControls(completeReport(), process.cwd())).not.toThrow();
  });

  it.each(['failed', 'pending', 'missing', 'duplicate', 'wrong suite'])('rejects a %s result', (kind) => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const report = completeReport();
    const [suite, other] = report.testResults;
    const [test] = suite.assertionResults;
    if (kind === 'wrong suite') other.assertionResults.push(suite.assertionResults.shift()!);
    else if (kind === 'missing') suite.assertionResults.shift();
    else if (kind === 'duplicate') suite.assertionResults.push(test);
    else test.status = kind;
    expect(() => verifyRuntimeControls(report, process.cwd())).toThrow(test.title);
  });
});
