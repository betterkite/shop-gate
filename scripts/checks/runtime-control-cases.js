const path = require('node:path');

// File and title together identify the release requirement in the Vitest JSON report.
const requiredControls = {
  'src/lib/eval/benchmark-repair.test.ts': [
    'executes fail -> repair -> revalidate with the parent request throughout',
    'terminalizes the parent state when applying a repair throws',
  ],
  'src/lib/agent/runtime/prisma-repository.integration.test.ts': [
    'lets durable cancellation fence a late generation worker',
    'closes a persisted-but-unclaimed orphan after the database-clock grace window',
  ],
  'src/lib/services/pi-agent-recovery.test.ts': [
    'recovers a terminal attempt that crashed with a prepared journal',
    'rolls a partially applied multi-file commit back and terminalizes its ledger',
  ],
  'src/lib/bi/agent/execution.integration.test.ts': [
    'aborts an in-flight provider on cancel without publishing an answer',
    'does not publish a persisted candidate after cancel',
    'recovers a persisted candidate once without another model call',
  ],
};

function verifyRuntimeControls(report, root) {
  const problems = [];
  for (const [file, titles] of Object.entries(requiredControls)) {
    const suites = report.testResults.filter((suite) => path.resolve(root, suite.name) === path.resolve(root, file));
    for (const title of titles) {
      const matches = suites.flatMap((suite) => suite.assertionResults.filter((test) => test.title === title));
      const status = matches.length === 1 ? matches[0].status : matches.length ? 'duplicate' : 'missing';
      console.log(`[runtime-control] ${status}: ${title}`);
      if (status !== 'passed') problems.push(title);
    }
  }
  if (problems.length) throw new Error(`Required Agent controls did not pass: ${problems.join(', ')}`);
}

module.exports = { requiredControls, verifyRuntimeControls };
