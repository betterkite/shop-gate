import { execFileSync } from 'node:child_process';

// Build an OPC package in memory. Paths and XML below are controlled test inputs.
export function workbookFixture(extra: Record<string, string> = {}) {
  const rel = (id: string, kind: string, target: string) =>
    '<Relationship Id="' +
    id +
    '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/' +
    kind +
    '" Target="' +
    target +
    '"/>';
  const rels = (items: string) =>
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    items +
    '</Relationships>';
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const sheet = (rows: string) =>
    '<worksheet xmlns="' + main + '"><sheetData>' + rows + '</sheetData></worksheet>';
  const parts = {
    '[Content_Types].xml':
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>',
    '_rels/.rels': rels(rel('w', 'officeDocument', 'xl/workbook.xml')),
    'xl/workbook.xml':
      '<workbook xmlns="' +
      main +
      '" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="汇总" sheetId="1" r:id="a"/><sheet name="订单" sheetId="2" r:id="b"/><sheet name="隐藏" state="hidden" sheetId="3" r:id="c"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': rels(
      rel('a', 'worksheet', 'worksheets/first.xml') +
        rel('b', 'worksheet', 'worksheets/second.xml') +
        rel('c', 'worksheet', 'worksheets/hidden.xml') +
        rel('s', 'sharedStrings', 'strings.xml'),
    ),
    'xl/strings.xml': '<sst xmlns="' + main + '"><si><r><t>订单</t></r><r><t>末项</t></r></si></sst>',
    'xl/worksheets/first.xml': sheet('<row r="1"><c r="A1" t="inlineStr"><is><t>汇总</t></is></c></row>'),
    'xl/worksheets/second.xml': sheet(
      '<row r="310"><c r="B310" t="s"><v>0</v></c><c r="C310"><f>1+2</f><v>3</v></c><c r="D310"><f>WEBSERVICE("https://unused.invalid")</f></c></row>',
    ),
    'xl/worksheets/hidden.xml': sheet('<row r="1"><c t="inlineStr"><is><t>不可见的备注</t></is></c></row>'),
    ...extra,
  };
  const writer = [
    'import io,json,sys,zipfile',
    'out=io.BytesIO()',
    'with zipfile.ZipFile(out,"w",compression=zipfile.ZIP_DEFLATED) as z:',
    '    for name,text in json.load(sys.stdin).items(): z.writestr(name,text.encode("utf-8"))',
    'sys.stdout.buffer.write(out.getvalue())',
  ].join('\n');
  return execFileSync(process.env.SHOPGATE_DOCUMENT_PYTHON || 'python3', ['-I', '-B', '-c', writer], {
    input: JSON.stringify(parts),
  });
}

// Minimal conventional PDF, including byte-accurate cross references and blank pages.
export function pdfFixture(pages: string[]) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count ' +
      pages.length +
      ' /Kids [' +
      pages.map((_, i) => 4 + 2 * i + ' 0 R').join(' ') +
      '] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  pages.forEach((text, i) => {
    const stream = text ? 'BT /F1 14 Tf 20 180 Td (' + text.replace(/[\\()]/g, '\\$&') + ') Tj ET\n' : '';
    objects.push(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 3 0 R >> >> /Contents ' +
        (5 + i * 2) +
        ' 0 R >>',
      '<< /Length ' + Buffer.byteLength(stream) + ' >>\nstream\n' + stream + 'endstream',
    );
  });
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((obj, i) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += 1 + i + ' 0 obj\n' + obj + '\nendobj\n';
  });
  const start = Buffer.byteLength(pdf);
  pdf +=
    'xref\n0 ' +
    offsets.length +
    '\n0000000000 65535 f \n' +
    offsets
      .slice(1)
      .map((n) => String(n).padStart(10, '0') + ' 00000 n \n')
      .join('');
  return Buffer.from(
    pdf + 'trailer\n<< /Size ' + offsets.length + ' /Root 1 0 R >>\nstartxref\n' + start + '\n%%EOF\n',
  );
}
