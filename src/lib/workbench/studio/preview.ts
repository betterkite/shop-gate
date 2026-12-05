import { bundleSchema, type Bundle } from './contracts';

const basePolicy =
  "default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; connect-src 'none'; worker-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; media-src 'none'; manifest-src 'none'; webrtc 'block'";
const meta = (policy: string) => '<meta http-equiv="Content-Security-Policy" content="' + policy + '">';
export const previewSandbox = 'allow-scripts';

// This fixed bootstrap runs only in the sandbox. Parse and materialize project markup
// there so even the browser's speculative resource loader never sees it in the host.
const bootstrap = `
(() => {
  'use strict';
  const {files, entry} = JSON.parse(document.getElementById('bundle').textContent);
  const contents = new Map(files.map(f => [f.path, f.content]));
  const root = 'https://studio.invalid/';
  function localPath(ref) {
    if (typeof ref !== 'string' || /^(?:[a-z][a-z0-9+.-]*:|\\/\\/)/i.test(ref)) return null;
    try {
      const url = new URL(ref, root + entry);
      if (url.origin !== 'https://studio.invalid') return null;
      const path = decodeURIComponent(url.pathname.slice(1));
      if (contents.has(path)) return path;
      return ref.startsWith('/') && entry.startsWith('public/') ? 'public/' + path : path;
    } catch { return null; }
  }
  window.fetch = async (input, init) => {
    const path = localPath(typeof input === 'string' ? input : null);
    if ((init?.method || 'GET').toUpperCase() !== 'GET' || !path || !contents.has(path))
      throw new TypeError('预览仅可读取应用内文件。');
    const mime = path.endsWith('.json') ? 'application/json' : path.endsWith('.csv') ? 'text/csv' : 'text/plain';
    return new Response(contents.get(path), {headers:{'Content-Type': mime + '; charset=utf-8'}});
  };
  const parsed = new DOMParser().parseFromString(contents.get(entry), 'text/html');
  parsed.querySelectorAll('base, meta, iframe, frame, object, embed, portal, fencedframe').forEach(el => el.remove());
  parsed.querySelectorAll('link').forEach(link => {
    const path = localPath(link.getAttribute('href'));
    if (link.relList.contains('stylesheet') && path && /\\.css$/i.test(path) && contents.has(path)) {
      const style = parsed.createElement('style');
      style.textContent = contents.get(path);
      if (link.media) style.media = link.media;
      link.replaceWith(style);
    } else link.remove();
  });
  const scripts = [];
  parsed.querySelectorAll('script').forEach(el => {
    const type = (el.getAttribute('type') || '').trim().toLowerCase();
    if (type && !['text/javascript','application/javascript','module'].includes(type)) return;
    const ref = el.getAttribute('src');
    const path = ref === null ? null : localPath(ref);
    const code = ref === null ? el.textContent : (path && /\\.js$/i.test(path) ? contents.get(path) : null);
    if (typeof code === 'string') scripts.push({type, code});
    el.remove();
  });
  for (const attr of parsed.documentElement.attributes) {
    if (attr.name === 'lang' || attr.name === 'dir' || attr.name === 'class')
      document.documentElement.setAttribute(attr.name, attr.value);
  }
  document.head.append(...parsed.head.childNodes);
  document.body.replaceWith(parsed.body);
  for (const item of scripts) {
    const script = document.createElement('script');
    if (item.type) script.type = item.type;
    script.textContent = item.code;
    document.body.append(script);
  }
})();
`;

function encodeDocument(html: string) {
  const bytes = new TextEncoder().encode(html);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

export function previewDocument(input: Bundle) {
  const bundle = bundleSchema.parse(input);
  const payload = JSON.stringify(bundle).replaceAll('<', '\\u003c');
  const inner =
    '<!doctype html><html><head><meta charset="utf-8">' +
    meta(basePolicy + "; frame-src 'none'") +
    '<meta http-equiv="x-dns-prefetch-control" content="off"><meta name="referrer" content="no-referrer"></head><body><script type="application/json" id="bundle">' +
    payload +
    '</script><script>' +
    bootstrap +
    '</script></body></html>';
  // The outer frame owns the navigation policy. A script in the inner document
  // cannot remove it or navigate its own frame to a network URL.
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    meta(basePolicy + '; frame-src data:') +
    '<meta http-equiv="x-dns-prefetch-control" content="off"><style>html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block}</style></head>' +
    '<body><iframe title="应用内容" sandbox="allow-scripts" referrerpolicy="no-referrer" src="data:text/html;charset=utf-8;base64,' +
    encodeDocument(inner) +
    '"></iframe></body></html>'
  );
}
