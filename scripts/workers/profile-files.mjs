import { constants } from 'node:fs';
import { opendir, open } from 'node:fs/promises';
import path from 'node:path';
const maximumBytes = 2 * 1024 * 1024;
const allowed = (name) =>
  typeof name === 'string' &&
  name.length <= 160 &&
  !name.startsWith('.') &&
  !/[\\/\x00-\x1f\x7f]/u.test(name) &&
  /\.(?:csv|tsv|txt|md|json)$/i.test(name);

export async function loadBytes(root, name, byteLimit = maximumBytes) {
  if (!allowed(name)) throw Error('文件名无效。');
  const f = await open(
    path.join(root, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const st = await f.stat();
    if (!st.isFile() || st.size > byteLimit) throw Error('文件过大或不可读。');
    const data = Buffer.alloc(st.size + 1);
    let size = 0;
    while (size < data.length) {
      const chunk = await f.read(data, size, data.length - size, size);
      if (!chunk.bytesRead) break;
      size += chunk.bytesRead;
    }
    if (size > st.size) throw Error('文件正在变化，请重试。');
    const end = await f.stat();
    if (size !== st.size || end.size !== st.size || end.ctimeMs !== st.ctimeMs) throw Error('文件正在变化。');
    return data.subarray(0, size);
  } finally {
    await f.close();
  }
}
export function delimited(input, sep) {
  const result = [];
  let row = [],
    cell = '',
    quoted = false,
    closed = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (input[i + 1] === '"') {
        cell += '"';
        i++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (c === sep) {
      row.push(cell);
      cell = '';
      closed = false;
    } else if (c === '\r' || c === '\n') {
      if (c === '\r' && input[i + 1] === '\n') i++;
      row.push(cell);
      result.push(row);
      row = [];
      cell = '';
      closed = false;
    } else if (c === '"' && !cell && !closed) quoted = true;
    else if (c === '"' || closed) throw Error('引号格式无效。');
    else cell += c;
    if (result.length > 10001 || row.length > 40) throw Error('表格过大。');
  }
  if (quoted) throw Error('引号未闭合。');
  if (row.length || cell || closed) {
    row.push(cell);
    result.push(row);
  }
  const [columns, ...rows] = result;
  return {
    columns,
    rows: rows.map((r) =>
      r.map((v) =>
        v.trim() === ''
          ? null
          : /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(v) && Number.isFinite(Number(v))
            ? Number(v)
            : v,
      ),
    ),
  };
}
export async function projectFile(root, cmd, profile) {
  if (!root || !path.isAbsolute(root)) throw Error('该环境没有挂载文件目录。');
  if (cmd.action === 'list') {
    const names = [],
      directory = await opendir(root);
    for await (const item of directory) {
      if (!item.isFile() || !allowed(item.name) || item.name <= (cmd.after || '')) continue;
      // Keep only the next page, including for large mounted directories.
      names.push(item.name);
      names.sort();
      if (names.length > 51) names.pop();
    }
    return { files: names.slice(0, 50), next: names.length > 50 ? names[49] : null };
  }
  const content = new TextDecoder('utf-8', { fatal: true }).decode(await loadBytes(root, cmd.file));
  if (cmd.action === 'read') {
    const offset = cmd.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > maximumBytes) throw Error('位置无效。');
    const end = Math.min(offset + 1800, content.length);
    let cut = end;
    if (end < content.length && end > offset && /[\uD800-\uDBFF]/.test(content[end - 1])) cut--;
    if (offset > content.length || /[\uDC00-\uDFFF]/.test(content[offset] ?? '')) throw Error('位置无效。');
    return { file: cmd.file, text: content.slice(offset, cut), next: cut < content.length ? cut : null };
  }
  if (cmd.action !== 'profile_file') throw Error('无法执行此操作。');
  const suffix = path.extname(cmd.file).toLowerCase();
  if (!['.json', '.csv', '.tsv'].includes(suffix)) throw Error('请选 CSV、TSV 或表格 JSON。');
  const table = suffix === '.json' ? JSON.parse(content) : delimited(content, suffix === '.tsv' ? '\t' : ',');
  return profile(table, 10000);
}
