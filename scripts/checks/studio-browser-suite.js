const path = require('node:path');

const studioBrowserSuite = 'src/lib/workbench/studio/preview.browser.test.ts';
const previewCase = 'runs local JavaScript, resolves project CSS and JSON/CSV, and gives the preview its own origin';

function verifyStudioBrowserSuite(report, root) {
  const file = path.resolve(root, studioBrowserSuite);
  const suites = report.testResults.filter(suite => path.resolve(root, suite.name) === file);
  const assertions = suites.flatMap(suite => suite.assertionResults);
  const preview = assertions.filter(test => test.title === previewCase);
  if (suites.length !== 1 || suites[0].status !== 'passed' || preview.length !== 1 ||
      assertions.some(test => test.status !== 'passed')) {
    throw new Error('Studio Chromium preview did not execute and pass: ' + studioBrowserSuite);
  }
  console.log('[studio-browser] Passed: ' + previewCase);
}

module.exports = { studioBrowserSuite, verifyStudioBrowserSuite };
