import { crc32 } from 'node:zlib';
import { bundleSchema, maxBundleBytes, maxFiles, type Bundle } from './contracts';

// ZIP's STORE method keeps both transfer size and extracted size bounded.
// Fixed DOS date 1980-01-01 makes a version's download deterministic.
export function sourceZip(input: Bundle): Uint8Array<ArrayBuffer> {
  const { files } = bundleSchema.parse(input);
  const local: Buffer[] = [],
    central: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const path = Buffer.from(file.path),
      bytes = Buffer.from(file.content);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6);
    header.writeUInt16LE(33, 12);
    header.writeUInt32LE(crc32(bytes), 14);
    header.writeUInt32LE(bytes.length, 18);
    header.writeUInt32LE(bytes.length, 22);
    header.writeUInt16LE(path.length, 26);
    local.push(header, path, bytes);

    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(20, 4);
    header.copy(record, 6, 4, 30);
    record.writeUInt32LE(offset, 42);
    central.push(record, path);
    offset += header.length + path.length + bytes.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  const size = offset + directory.length + end.length;
  if (size > maxBundleBytes + maxFiles * (76 + 2 * 180 * 4) + 22) throw new RangeError('归档过大。');
  return Uint8Array.from(Buffer.concat([...local, directory, end], size));
}
