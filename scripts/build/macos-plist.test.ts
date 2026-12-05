import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const builderRequire = createRequire(require.resolve('app-builder-lib/package.json'));
const { parsePlistFile, savePlistFile } = builderRequire('./out/util/plist.js');

it('reads and rewrites Electron Info.plist through the macOS packager', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'shopgate-info-plist-'));
  const file = path.join(directory, 'Info.plist');
  try {
    await writeFile(file, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.github.Electron</string>
  <key>CFBundleDisplayName</key><string>零售 &amp; Electron</string>
  <key>NSHighResolutionCapable</key><true/>
</dict></plist>`);
    const info = await parsePlistFile(file);
    expect(info).toEqual({
      CFBundleIdentifier: 'com.github.Electron',
      CFBundleDisplayName: '零售 & Electron',
      NSHighResolutionCapable: true,
    });
    const renamed = { ...info, CFBundleIdentifier: 'com.shopgate.desktop', CFBundleExecutable: 'Shop Gate' };
    await savePlistFile(file, renamed);
    expect(await parsePlistFile(file)).toEqual(renamed);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
