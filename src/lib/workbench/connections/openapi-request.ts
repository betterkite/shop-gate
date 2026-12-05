import { ConnectionError } from './catalog';
import { matchesType, type ReadOperation } from './openapi-description';

const invalid = (message: string) => new ConnectionError(422, 'INVALID_INPUT', message);

function matchesFormat(text: string, format?: string) {
  if (format === 'uuid') return /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(text);
  if (format === 'int32') return Number(text) >= -2147483648 && Number(text) <= 2147483647;
  if (format === 'date' || format === 'date-time') {
    const day = text.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
    const parsed = new Date(day);
    if (!Number.isFinite(parsed.valueOf()) || !parsed.toISOString().startsWith(day + 'T')) return false;
    if (format === 'date') return text === day;
    return /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(text) && Number.isFinite(Date.parse(text));
  }
  return true;
}

export function operationUrl(base: string, op: ReadOperation, input: string) {
  let values: Record<string, unknown>;
  try {
    values = JSON.parse(input);
    if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error();
  } catch { throw invalid('请以 JSON 对象提供已声明的参数。'); }
  if (Object.keys(values).some(key => !op.parameters.some(p => p.name === key))) throw invalid('请求中包含未声明的参数。');
  const url = new URL(base);
  let path = op.path;
  for (const p of op.parameters) {
    if (!Object.hasOwn(values, p.name)) {
      if (p.required) throw invalid('缺少必填参数 ' + p.name + '。');
      continue;
    }
    const value = values[p.name];
    if (!matchesType(value, p.type) || (p.choices && !p.choices.includes(value))) throw invalid('参数类型或取值无效：' + p.name);
    const text = String(value);
    if (!matchesFormat(text, p.format) || !text.isWellFormed() || /[\u0000-\u001f\u007f]/.test(text) || Buffer.byteLength(text) > 512
        || (typeof value === 'number' && (value < (p.minimum ?? -Infinity) || value > (p.maximum ?? Infinity)))
        || (typeof value === 'string' && ([...value].length < (p.minLength ?? 0) || [...value].length > (p.maxLength ?? Infinity))))
      throw invalid('参数超出允许范围：' + p.name);
    if (p.location === 'path') {
      if (!/^[\p{L}\p{N}_.~-]+$/u.test(text) || text === '.' || text === '..') throw invalid('路径参数必须是单个有效标识。');
      path = path.replaceAll('{' + p.name + '}', encodeURIComponent(text));
    } else url.searchParams.set(p.name, text);
  }
  const segments = path.slice(1).split('/');
  if (op.competingPaths.some(sibling => sibling.slice(1).split('/').every((s, i) => s.startsWith('{') || s === segments[i])))
    throw invalid('参数与同一服务中的其他路由冲突。');
  // Only assign a pathname. No input is ever resolved as a URL or authority.
  url.pathname = url.pathname.replace(/\/$/, '') + path;
  if (url.href.length > 4096) throw invalid('请求地址超出长度上限。');
  return url;
}

export function projectResponse(body: string, fields: string[], redact: (text: string) => string) {
  const invalidResult = () => new ConnectionError(502, 'READ_FAILED', '上游 JSON 与登记的返回字段不匹配。');
  let raw: unknown;
  try { raw = JSON.parse(body); } catch { throw invalidResult(); }
  const rows = Array.isArray(raw) ? raw : [raw];
  if (rows.length > 100) throw invalidResult();
  const projected = rows.map(row => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw invalidResult();
    const selected: Record<string, unknown> = {};
    for (const key of fields) {
      if (!Object.hasOwn(row, key)) continue;
      const v = row[key];
      if (v !== null && !['string','number','boolean'].includes(typeof v)) throw invalidResult();
      selected[key] = typeof v === 'string' ? redact(v) : v;
    }
    if (!Object.keys(selected).length) throw invalidResult();
    return selected;
  });
  return JSON.stringify(Array.isArray(raw) ? projected : projected[0]);
}
