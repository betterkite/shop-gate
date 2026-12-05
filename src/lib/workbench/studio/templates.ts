import { bundleSchema, type Bundle, type StudioFile, type Source } from './contracts';

const styles = [
  ':root { color-scheme: light; font: 16px/1.6 system-ui, sans-serif; color: #163a38; background: #f4f8f5; }',
  'body { margin: 0; } main { max-width: 48rem; margin: auto; padding: clamp(2rem, 8vw, 6rem) 1.5rem; }',
  'h1 { font-size: clamp(2rem, 6vw, 3.7rem); line-height: 1.1; letter-spacing: -.045em; }',
  'button { font: inherit; color: white; background: #186b60; border: 0; border-radius: .45rem; padding: .55rem 1rem; cursor: pointer; }',
  'dl { display: grid; gap: .8rem; grid-template-columns: repeat(auto-fit,minmax(8rem,1fr)); }',
  'dl div { padding: 1rem; background: white; border: 1px solid #d3e4db; border-radius: .6rem; } dd { margin: .3rem 0 0; font-size: 1.7rem; font-weight: 650; }',
].join('\n');
function document(title: string, body: string, script = false) {
  return (
    '<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">\n<title>' +
    title +
    '</title>\n<link rel="stylesheet" href="./styles.css">\n</head>\n<body>\n<main>\n' +
    body +
    '\n</main>' +
    (script ? '\n<script src="./app.js"></script>' : '') +
    '\n</body>\n</html>'
  );
}
export function fromTemplate(kind: Extract<Source, { kind: 'template' }>['template']): Bundle {
  const files: StudioFile[] = [{ path: 'styles.css', content: styles }];
  let html: string;
  if (kind === 'dashboard') {
    html = document('门店快报', '<h1>门店快报</h1>\n<p>示例经营数据</p>\n<dl id="metrics"></dl>', true);
    files.push(
      {
        path: 'metrics.json',
        content: JSON.stringify(
          [
            { label: '订单数', value: 128 },
            { label: '商品件数', value: 246 },
          ],
          null,
          2,
        ),
      },
      {
        path: 'app.js',
        content: [
          "fetch('./metrics.json').then(r => r.json()).then(rows => {",
          '  for (const row of rows) {',
          "    const group = document.createElement('div');",
          "    const label = document.createElement('dt');",
          "    const value = document.createElement('dd');",
          '    label.textContent = row.label;',
          '    value.textContent = String(row.value);',
          '    group.append(label, value);',
          "    document.querySelector('#metrics').append(group);",
          '  }',
          '});',
        ].join('\n'),
      },
    );
  } else if (kind === 'landing') {
    html = document(
      '门店开放日',
      '<h1>门店开放日</h1>\n<p>了解本季新品和店内活动。</p>\n<button id="toggle">查看活动时间</button>\n<p id="details" hidden>周六 10:00–16:00</p>',
      true,
    );
    files.push({
      path: 'app.js',
      content:
        "document.querySelector('#toggle').addEventListener('click', () => {\n  const details = document.querySelector('#details');\n  details.hidden = !details.hidden;\n});",
    });
  } else {
    html = document('我的应用', '<h1>我的应用</h1>\n<p>在这里写下第一段内容。</p>');
  }
  return { entry: 'index.html', files: [{ path: 'index.html', content: html }, ...files] };
}
export function fromImported(files: StudioFile[]): Bundle {
  const entry =
    files.find((f) => /(^|\/)index\.html$/i.test(f.path)) ?? files.find((f) => /\.html$/i.test(f.path));
  if (entry) return bundleSchema.parse({ entry: entry.path, files });
  // A data-only result remains editable and gets an ordinary, downloadable HTML entry.
  const data = files.find((f) => /\.(csv|json)$/i.test(f.path));
  const assets = files
    .filter((f) => /\.(css|js)$/i.test(f.path))
    .map((f) => {
      const ref = './' + f.path.split('/').map(encodeURIComponent).join('/');
      return /\.css$/i.test(f.path)
        ? '<link rel="stylesheet" href="' + ref + '">'
        : '<script defer src="' + ref + '"></script>';
    })
    .join('\n');
  const html =
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>项目成果</title>' +
    assets +
    '<h1>项目成果</h1>' +
    (data
      ? '<pre id="result"></pre><script>fetch(' +
        JSON.stringify('./' + data.path) +
        ').then(r=>r.text()).then(text=>document.querySelector("#result").textContent=text)</script>'
      : '<p>已导入项目文件。</p>') +
    '</html>';
  return bundleSchema.parse({
    entry: 'index.html',
    files: [{ path: 'index.html', content: html }, ...files],
  });
}
