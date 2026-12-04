import { parse } from 'next/dist/compiled/node-html-parser';
import { PREVIEW_CONFIG } from '@/lib/config/constants';
import { prisma } from '@/lib/db/client';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { archivedPreviewIndex, readArtifact, selectedRevision, digest } from './results';

const blocked = () => new WorkbenchProblem(409, '此版本没有可核验的运行预览，请查看已验收的成果文件。');
const limit = 2 * 1024 * 1024;
const tags = new Set(
  'main article section header footer div span p h1 h2 h3 h4 h5 h6 strong em small ul ol li dl dt dd table thead tbody tr td th caption figure figcaption br hr pre code blockquote'.split(
    ' ',
  ),
);
const skip = new Set(
  'head script style noscript template iframe object embed link meta base form input button svg math audio video canvas'.split(
    ' ',
  ),
);
function escape(s: string) {
  return s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** Rebuild static content from text and fixed element names. Generated scripts,
 * URLs, style sheets and attributes are never served from the application origin. */
export function staticDocument(html: string) {
  const root = parse(html),
    body = root.querySelector('body');
  if (!body) throw blocked();
  let count = 0,
    visible = false;
  function render(node: typeof root, depth: number): string {
    if (++count > 50000 || depth > 150) throw blocked();
    if (node.nodeType === 3) {
      const text = node.textContent;
      if (text.trim()) visible = true;
      return escape(text);
    }
    if (node.nodeType !== 1) return '';
    const tag = node.tagName?.toLowerCase() ?? '';
    if (skip.has(tag)) return '';
    const children = node.childNodes.map((n) => render(n, depth + 1)).join('');
    return tags.has(tag) ? '<' + tag + '>' + children + '</' + tag + '>' : children;
  }
  const content = render(body, 0);
  if (!visible) throw new WorkbenchProblem(409, '此预览依赖交互脚本，请查看已验收文件。');
  return (
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src &apos;none&apos;; style-src &apos;unsafe-inline&apos;; base-uri &apos;none&apos;; form-action &apos;none&apos;"><meta name="viewport" content="width=device-width,initial-scale=1"><title>项目预览</title><style>body{font:15px/1.65 system-ui;color:#182833;padding:16px;overflow-wrap:anywhere}table{border-collapse:collapse}th,td{border:1px solid #cbd5df;padding:6px}pre{white-space:pre-wrap}h1,h2,h3{line-height:1.3}section,article{margin-block:1em}</style><body>' +
    content +
    '</body></html>'
  );
}
function localTarget(url: string, port: number) {
  const start = Number(process.env.PREVIEW_PORT_START || PREVIEW_CONFIG.FALLBACK_PORT_START);
  const end = Number(process.env.PREVIEW_PORT_END || PREVIEW_CONFIG.FALLBACK_PORT_END);
  return (
    Number.isInteger(start) &&
    Number.isInteger(end) &&
    port >= Math.max(1, start) &&
    port <= Math.min(65535, end) &&
    [`http://localhost:${port}`, `http://127.0.0.1:${port}`, `http://[::1]:${port}`].includes(url)
  );
}
export async function previewDocument(headers: Headers, ws: string, id: string, receipt: string) {
  const checked = await selectedRevision(headers, ws, id, receipt);
  const archive = archivedPreviewIndex(checked.rev);
  if (archive >= 0) {
    const file = await readArtifact(headers, ws, id, receipt, archive);
    if (file.sha256 !== checked.rev.preview.responseSha256) throw blocked();
    return staticDocument(file.content);
  }
  async function target({ project, rev }: typeof checked) {
    const latest = await prisma.userRequest.findFirst({
      where: { projectId: id },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, status: true },
    });
    const p = rev.preview;
    if (
      latest?.id !== rev.requestId ||
      latest.status !== 'completed' ||
      project.previewUrl !== p.url ||
      project.previewPort !== p.port ||
      !localTarget(p.url, p.port)
    )
      throw blocked();
    return p;
  }
  const p = await target(checked);
  const { previewManager } = await import('@/lib/services/preview');
  const status = await previewManager.getReconciledStatus(id, p.url, p.port);
  if (status.status !== 'running' || status.port !== p.port || !status.url || !localTarget(status.url, p.port))
    throw blocked();
  let bytes: Buffer;
  try {
    const res = await fetch(p.url, {
      headers: { Accept: 'text/html' },
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
    });
    if (
      res.status !== 200 ||
      res.headers.get('content-type')?.split(';')[0].trim() !== 'text/html' ||
      Number(res.headers.get('content-length')) > limit ||
      !res.body
    )
      throw blocked();
    const reader = res.body.getReader(),
      parts: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) throw blocked();
        parts.push(value);
      }
    } finally {
      await reader.cancel();
    }
    bytes = Buffer.concat(parts);
  } catch {
    throw blocked();
  }
  if (digest(bytes) !== p.responseSha256) throw blocked();
  const doc = staticDocument(bytes.toString('utf8'));
  await target(await selectedRevision(headers, ws, id, receipt));
  return doc;
}
