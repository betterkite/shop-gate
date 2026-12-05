const { totalmem } = require('node:os');

const memoryMiB = Math.floor(Math.min(totalmem(), process.constrainedMemory() || Infinity) / 1024 ** 2);
const smallBuildHost = memoryMiB <= 8192;

function compilerNodeOptions(options = '', largeHostHeapMiB) {
  const defaults = [];
  // Keep the full type graph, with room for the compiler's native allocations.
  const heap = smallBuildHost ? Math.max(128, Math.min(2624, memoryMiB - 128)) : largeHostHeapMiB;
  if (heap && !/--max[-_]old[-_]space[-_]size(?:=|\s)/.test(options)) {
    defaults.push('--max-old-space-size=' + heap);
  }
  if (smallBuildHost && !/--max[-_]semi[-_]space[-_]size(?:=|\s)/.test(options)) {
    defaults.push('--max-semi-space-size=8');
  }
  return [options, ...defaults].filter(Boolean).join(' ');
}

module.exports = { smallBuildHost, compilerNodeOptions };
