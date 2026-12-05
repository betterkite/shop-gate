import { spawn } from 'node:child_process';
import path from 'node:path';
import { z } from 'zod';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { maxChatFileBytes } from '@/lib/workbench/chat/file-contracts';

const row = z.union([
  z.strictObject({ sheet: z.string().min(1).max(128), row: z.number().int().positive(), text: z.string() }),
  z.strictObject({ page: z.number().int().positive(), text: z.string() }),
]);
export type BinaryRow = z.infer<typeof row>;
let parsing = 0;

export async function binaryRows(
  kind: 'pdf' | 'xlsx',
  bytes: Buffer,
  signal?: AbortSignal,
): Promise<BinaryRow[]> {
  if (!bytes.length || bytes.length > maxChatFileBytes)
    throw new WorkbenchProblem(413, '原件须为 1 字节至 1 MiB。');
  signal?.throwIfAborted();
  if (parsing >= 2) throw new WorkbenchProblem(429, '文件解析繁忙，请稍后再试。');
  parsing++;
  try {
    return await new Promise<BinaryRow[]>((resolve, reject) => {
      const timeout = AbortSignal.timeout(12000);
      const canceled = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const directory = path.join(process.cwd(), 'src/lib/workbench/documents');
      const command = kind === 'pdf' ? process.execPath : process.env.SHOPGATE_DOCUMENT_PYTHON || 'python3';
      const args =
        kind === 'pdf'
          ? [path.join(directory, 'read-pdf.mjs')]
          : ['-I', '-B', path.join(directory, 'extract.py'), kind];
      const worker = spawn(command, args, {
        stdio: ['pipe', 'pipe', 'ignore'],
        env: {
          PATH: process.env.PATH,
          NODE_ENV: process.env.NODE_ENV,
          ...(kind === 'pdf' && { ELECTRON_RUN_AS_NODE: '1' }),
        },
        shell: false,
      });
      const chunks: Buffer[] = [];
      let size = 0;
      const stop = () => {
        worker.kill('SIGKILL');
      };
      canceled.addEventListener('abort', stop, { once: true });
      worker.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) stop();
        else chunks.push(chunk);
      });
      worker.on('error', () => reject(new WorkbenchProblem(503, '服务器的本地文档解析器不可用。')));
      // A child that rejects input can close stdin before Node finishes its write.
      worker.stdin.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EPIPE') {
          stop();
          reject(error);
        }
      });
      worker.once('close', (code, termination) => {
        canceled.removeEventListener('abort', stop);
        if (canceled.aborted) return reject(new WorkbenchProblem(408, '文档解析超时或已取消。'));
        if (size > 4 * 1024 * 1024 || code === 21 || termination)
          return reject(new WorkbenchProblem(413, '文档解压、页数、文本量或处理时间超过上限。'));
        if (code === 22)
          return reject(
            new WorkbenchProblem(
              422,
              kind === 'pdf'
                ? '此 PDF 没有可读取的文字层。请先进行 OCR，再导入。'
                : '工作簿没有可读取的单元格。',
            ),
          );
        if (code === 23)
          return reject(new WorkbenchProblem(503, '发布包缺少 PDF 解析器，请重新安装锁定的应用依赖。'));
        if (code === 20) return reject(new WorkbenchProblem(422, '文档已加密、格式无效或包含不支持的结构。'));
        if (code !== 0) return reject(new WorkbenchProblem(500, '本地文档解析器未能完成读取。'));
        try {
          resolve(
            z
              .array(row)
              .max(20000)
              .parse(JSON.parse(Buffer.concat(chunks).toString('utf8'))),
          );
        } catch {
          reject(new WorkbenchProblem(500, '本地文档解析器返回了无效的结果。'));
        }
      });
      worker.stdin.end(bytes);
    });
  } finally {
    parsing--;
  }
}

export function binaryKind(name: string) {
  const extension = name.split('.').at(-1)?.toLowerCase();
  return extension === 'pdf' || extension === 'xlsx' ? extension : undefined;
}

export function rowLocation(row: BinaryRow) {
  return 'page' in row ? '第 ' + row.page + ' 页' : '工作表「' + row.sheet + '」第 ' + row.row + ' 行';
}

export function indexedText(rows: BinaryRow[], maxBytes: number) {
  const lines: string[] = [];
  let size = 0;
  for (const row of rows) {
    const location = rowLocation(row).replace(/[\t\n\r]/g, ' ');
    const line = location + '\t' + row.text;
    size += Buffer.byteLength(line) + (lines.length ? 1 : 0);
    if (size > maxBytes) throw new WorkbenchProblem(413, '提取正文超过上限，请拆分工作表或 PDF 后导入。');
    lines.push(line);
  }
  return lines.join('\n');
}
