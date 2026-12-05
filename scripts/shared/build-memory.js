const { totalmem } = require('node:os');

const memoryMiB = Math.floor(Math.min(totalmem(), process.constrainedMemory() || Infinity) / 1024 ** 2);
const smallBuildHost = memoryMiB <= 8192;

function compilerNodeOptions(options = '', largeHostHeapMiB) {
  const defaults = [];
  // Keep the full type graph, with room for the compiler's native allocations.
  // Reserve at least 640 MiB for the parent and native allocations before
  // giving the production type checker more room on 3.5–8 GiB hosts.
  const smallHostCap = Math.max(2624, Math.min(3008, memoryMiB - 640));
  const heap = smallBuildHost ? Math.max(128, Math.min(smallHostCap, memoryMiB - 128)) : largeHostHeapMiB;
  if (heap && !/--max[-_]old[-_]space[-_]size(?:=|\s)/.test(options)) {
    defaults.push('--max-old-space-size=' + heap);
  }
  if (smallBuildHost && !/--max[-_]semi[-_]space[-_]size(?:=|\s)/.test(options)) {
    defaults.push('--max-semi-space-size=8');
  }
  return [options, ...defaults].filter(Boolean).join(' ');
}

module.exports = { smallBuildHost, compilerNodeOptions };
