// Report locations refer to the original record, independent of model tokenization.
export type LocatedRow = { location: string; position: number; sheet?: string; text: string };
export type RowQuery = { query?: string; position?: number; sheet?: string; tail?: boolean };

export function safeSlice(text: string, start: number, length: number) {
  return text.slice(start, start + length).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '');
}

function* records(text: string, delimiter?: string) {
  let start = 0,
    inQuotes = false,
    fieldStart = true;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (delimiter && c === '"') {
      if (inQuotes && text[i + 1] === '"') {
        i++;
        continue;
      }
      if (inQuotes || fieldStart) inQuotes = !inQuotes;
    }
    if (!inQuotes && (c === '\r' || c === '\n')) {
      yield text.slice(start, i);
      if (c === '\r' && text[i + 1] === '\n') i++;
      start = i + 1;
      fieldStart = true;
    } else fieldStart = !inQuotes && c === delimiter;
  }
  if (start < text.length) yield text.slice(start);
}

export function* documentRows(name: string, body: string): Generator<LocatedRow> {
  const extension = name.split('.').at(-1)?.toLowerCase();
  const separator = extension === 'csv' ? ',' : extension === 'tsv' ? '\t' : undefined;
  let number = 0;
  for (const text of records(body.replace(/^\uFEFF/, ''), separator)) {
    number++;
    if (extension === 'xlsx' || extension === 'pdf') {
      const split = text.indexOf('\t');
      const location = text.slice(0, split);
      const sheet = /^工作表「(.+)」第 (\d+) 行$/u.exec(location);
      const page = /^第 (\d+) 页$/u.exec(location);
      if (split > 0 && (sheet || page)) {
        yield {
          location,
          position: Number(sheet ? sheet[2] : page![1]),
          ...(sheet && { sheet: sheet[1] }),
          text: text.slice(split + 1),
        };
        continue;
      }
    }
    yield { location: '第 ' + number + ' 行', position: number, text };
  }
}

export function locate(rows: Iterable<LocatedRow>, query: RowQuery, limit = 4) {
  const term = query.query?.trim().toLowerCase() ?? '';
  const hits: { location: string; text: string }[] = [];
  for (const row of rows) {
    if (
      !row.text.trim() ||
      (query.position !== undefined && row.position !== query.position) ||
      (query.sheet !== undefined && row.sheet !== query.sheet)
    )
      continue;
    const pos = term ? row.text.toLowerCase().indexOf(term) : 0;
    if (pos < 0) continue;
    hits.push({ location: row.location, text: safeSlice(row.text, Math.max(0, pos - 48), 320) });
    if (!query.tail && hits.length === limit) break;
    if (hits.length > limit) hits.shift();
  }
  return hits;
}

// Keep the location even if the matching cell is far to the right of a wide row.
export function reportSnippet(name: string | null, body: string, terms: string[]) {
  if (!name || !/\.(csv|tsv|xlsx|pdf)$/i.test(name)) return;
  for (const term of terms.length ? terms : ['']) {
    const [hit] = locate(documentRows(name, body), { query: term }, 1);
    if (hit) return { location: hit.location, text: safeSlice(hit.location + ' · ' + hit.text, 0, 360) };
  }
}
