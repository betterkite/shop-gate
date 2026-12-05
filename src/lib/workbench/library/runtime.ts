import { authoredDetail, searchAuthored, type Ranked } from './repository';
import { shippedCatalog, shippedDetail } from './shipped';
import { PAGE_SIZE, type LibraryDetail, type LibraryEntry, type LibraryKind } from './types';
import { LibraryError, boundedSnippet, missing, queryTerms } from './validation';

export async function getLibraryDetail(
  workspaceId: string,
  id: string,
  editing = false,
  version?: number,
): Promise<LibraryDetail> {
  if (!workspaceId.trim()) throw missing();
  if (/^(skill|method)-/.test(id)) {
    const entry = await shippedDetail(id, version);
    if (!entry) throw missing();
    return entry;
  }
  return authoredDetail(workspaceId, id, editing, version);
}

type Options = {
  query?: string;
  kind?: LibraryKind;
  version?: number;
  editing?: boolean;
  offset?: number;
  limit?: number;
};
export async function browseLibrary(workspaceId: string, options: Options = {}) {
  if (!workspaceId.trim()) throw missing();
  const { query = '', kind, version, editing = false, offset = 0, limit = PAGE_SIZE } = options;
  const terms = queryTerms(query);
  const catalog = kind === 'document' || kind === 'note' ? [] : await shippedCatalog();
  // At most catalog.length shipped rows can precede this page in the merged order.
  const databaseOffset = Math.max(0, offset - catalog.length);
  const remainingOffset = offset - databaseOffset;
  const rows = await searchAuthored(
    workspaceId,
    terms,
    databaseOffset,
    remainingOffset + limit + 1,
    editing,
    kind,
    version,
  );
  const seen = new Set<string>();
  for (const entry of catalog) {
    if (
      (kind && entry.kind !== kind) ||
      (version !== undefined && entry.version !== version) ||
      seen.has(entry.id)
    )
      continue;
    seen.add(entry.id);
    const title = entry.title.toLowerCase(),
      body = entry.text.toLowerCase(),
      keywords = entry.keywords.toLowerCase();
    let score = 0,
      position: number | undefined;
    for (const term of terms) {
      const index = body.indexOf(term);
      if (index !== -1) position = Math.min(position ?? index, index);
      if (title.includes(term)) score += 4;
      else if (index !== -1 || keywords.includes(term)) score += 1;
    }
    if (terms.length && !score) continue;
    rows.push({
      id: entry.id,
      title: entry.title,
      kind: entry.kind,
      version: entry.version,
      versionLabel: entry.versionLabel,
      status: entry.status,
      text: boundedSnippet(entry.text, position),
      score,
      timestamp: Date.parse(entry.release.createdAt),
    });
  }
  rows.sort(
    (a, b) => b.score - a.score || b.timestamp - a.timestamp || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  function summary(row: Ranked): LibraryEntry {
    return {
      id: row.id,
      title: row.title,
      text: row.text,
      version: row.version,
      versionLabel: row.versionLabel,
      status: row.status,
      kind: row.kind,
    };
  }
  return {
    entries: rows.slice(remainingOffset, remainingOffset + limit).map(summary),
    hasMore: rows.length > remainingOffset + limit,
  };
}

// Callers supply their authorized run workspace. A pinned reference can only resolve there.
// Neither retrieval path executes skill code or consults a remote knowledge provider.
export async function searchLibrary(
  workspaceId: string,
  query: string,
  limit = 5,
): Promise<Array<{ id: string; title: string; text: string; version: number }>> {
  if (!workspaceId.trim() || !query.trim() || !Number.isFinite(limit) || limit < 1) return [];
  const value = query.trim();
  let entries: LibraryEntry[];
  if (/^(?:https?:\/\/[^/]+)?\/workbench\/library\?/.test(value)) {
    const pinned = parseReference(value);
    if (!pinned || pinned.workspaceId !== workspaceId) return [];
    try {
      entries = [await getLibraryDetail(workspaceId, pinned.id, false, pinned.version)];
    } catch (error) {
      if (error instanceof LibraryError && error.status === 404) return [];
      throw error;
    }
  } else {
    if (!queryTerms(value).length) return [];
    entries = (await browseLibrary(workspaceId, { query, limit: Math.min(12, Math.floor(limit)) })).entries;
  }
  return entries.map(({ id, title, text, version }) => ({ id, title, text: boundedSnippet(text), version }));
}

export function parseReference(value: string) {
  try {
    const params = new URL(value, 'https://shopgate.invalid').searchParams;
    const workspaceId = params.get('workspace_id'),
      id = params.get('id');
    const version = Number(params.get('version'));
    if (!workspaceId || !id || !Number.isSafeInteger(version) || version < 1 || version > 2147483647)
      return null;
    return { workspaceId, id, version };
  } catch {
    return null;
  }
}
