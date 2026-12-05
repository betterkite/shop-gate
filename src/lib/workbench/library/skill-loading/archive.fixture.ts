import { gzipSync } from 'node:zlib';

// Build an in-memory ustar stream without opening files or invoking a shell.
type Item = { path: string; text?: string; bytes?: Uint8Array; type?: '0' | '1' | '2' | '5' };
export function fixtureArchive(items: Item[]) {
  const blocks: Buffer[] = [];
  const octal = (value: number, width: number) => value.toString(8).padStart(width - 1, '0') + '\0';
  for (const item of items) {
    const header = Buffer.alloc(512);
    const body = item.bytes ? Buffer.from(item.bytes) : Buffer.from(item.text ?? '');
    header.write(item.path, 0, 100);
    header.write(octal(0o644, 8), 100);
    header.write(octal(0, 8), 108);
    header.write(octal(0, 8), 116);
    header.write(octal(body.length, 12), 124);
    header.write(octal(0, 12), 136);
    header.fill(32, 148, 156);
    header.write(item.type ?? '0', 156);
    if (item.type === '1' || item.type === '2') header.write('outside', 157);
    header.write('ustar\0', 257);
    header.write('00', 263);
    header.write(
      octal(
        header.reduce((sum, b) => sum + b, 0),
        7,
      ) + ' ',
      148,
    );
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}
