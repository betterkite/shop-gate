// Desktop dependencies are absent from production-only installs.
const { execFileSync } = require('node:child_process');

try {
  require.resolve('electron-builder/package.json');
} catch (error) {
  if (error.code === 'MODULE_NOT_FOUND') process.exit(0);
  throw error;
}

// node-gyp 12 passes its header extractor to pipeline(); tar 8 accepts the stream via input.
execFileSync(process.execPath, [
  require.resolve('patch-package/index.js'), '--patch-dir', 'scripts/build/patches', '--error-on-fail',
], { stdio: 'inherit' });
