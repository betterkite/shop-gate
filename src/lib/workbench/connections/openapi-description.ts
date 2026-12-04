// Shared by the local-file preview and the server's operator catalog. Reads JSON data only.
export const MAX_DESCRIPTION_BYTES = 65536;
export type Scalar = string | number | boolean;
export type ParameterType = 'string' | 'integer' | 'number' | 'boolean';
export interface Parameter {
  name: string; location: 'path' | 'query'; type: ParameterType; required: boolean;
  format?: string; minimum?: number; maximum?: number; minLength?: number; maxLength?: number; choices?: Scalar[];
}
export interface RouteGrant { operationId: string; path: string }
export interface ReadOperation extends RouteGrant {
  parameters: Parameter[];
  competingPaths: string[];
}

type Obj = Record<string, unknown>;
function obj(value: unknown): Obj {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('需要 JSON 对象。');
  return value as Obj;
}
const identifier = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
export function safeField(name: string) {
  return identifier.test(name) && !Object.hasOwn(Object.prototype, name)
    && !/(?:token|secret|password|authorization|credential|cookie|api[-_]?key|private[-_]?key)/i.test(name)
    && !/^SHOPGATE_WB_/i.test(name);
}
const placeholder = /^\{([a-zA-Z][a-zA-Z0-9_-]{0,63})\}$/;
export function safeRoute(path: string) {
  if (path === '/') return true;
  return path.length <= 256 && path.startsWith('/') && path.slice(1).split('/').every(part =>
    part !== '.' && part !== '..' && (/^[A-Za-z0-9_.~-]+$/.test(part) || placeholder.test(part)));
}
function component(value: unknown, kind: 'parameters' | 'schemas' | 'responses', document: Obj): Obj {
  let item = obj(value);
  for (let i = 0; Object.hasOwn(item, '$ref'); i++) {
    const prefix = '#/components/' + kind + '/';
    const reference = item.$ref;
    if (i >= 4 || Object.keys(item).length !== 1 || typeof reference !== 'string' || !reference.startsWith(prefix))
      throw new Error('仅支持文档内的组件引用。');
    const key = reference.slice(prefix.length);
    const definitions = obj(obj(document.components)[kind]);
    if (!identifier.test(key) || !Object.hasOwn(definitions, key)) throw new Error('本地组件引用无效。');
    item = obj(definitions[key]);
  }
  return item;
}

export function matchesType(value: unknown, type: ParameterType): value is Scalar {
  if (type === 'integer') return Number.isSafeInteger(value);
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  return typeof value === type;
}

function parameterList(raw: unknown, document: Obj) {
  const result = new Map<string, Parameter>();
  if (raw === undefined) return result;
  if (!Array.isArray(raw) || raw.length > 16) throw new Error('每项操作最多支持 16 个标量参数。');
  for (const entry of raw) {
    const p = component(entry, 'parameters', document);
    const name = p.name, location = p.in;
    if (typeof name !== 'string' || !safeField(name) || /^(?:url|uri|endpoint|redirect|method|command|cmd|shell|sql)$/i.test(name)
        || (location !== 'path' && location !== 'query') || p.content || p.allowReserved || p.allowEmptyValue
        || (p.style !== undefined && p.style !== (location === 'path' ? 'simple' : 'form'))
        || (p.required !== undefined && typeof p.required !== 'boolean') || (location === 'path' && p.required !== true))
      throw new Error('仅支持已声明的普通路径参数和查询参数。');
    const schema = component(p.schema, 'schemas', document);
    const type = schema.type;
    if (type !== 'string' && type !== 'boolean' && type !== 'number' && type !== 'integer') throw new Error('参数类型须为标量。');
    const keys = ['type', 'format', 'title', 'description', 'example', 'examples', 'default', 'deprecated', 'enum',
      ...(type === 'string' ? ['minLength', 'maxLength'] : type === 'boolean' ? [] : ['minimum', 'maximum'])];
    if (Object.keys(schema).some(key => !keys.includes(key))) throw new Error('参数使用了未支持的模式约束。');
    const param: Parameter = { name, location, type, required: p.required === true };
    if (schema.format !== undefined) {
      const formats = { string: ['uuid', 'date', 'date-time'], integer: ['int32', 'int64'], number: ['float', 'double'], boolean: [] as string[] };
      if (typeof schema.format !== 'string' || !formats[type].includes(schema.format)) throw new Error('参数格式尚不受支持。');
      param.format = schema.format;
    }
    for (const bound of ['minLength', 'maxLength', 'minimum', 'maximum'] as const) {
      const v = schema[bound];
      if (v === undefined) continue;
      if (typeof v !== 'number' || !Number.isFinite(v) || (bound.endsWith('Length') && (!Number.isSafeInteger(v) || v < 0)))
        throw new Error('参数范围无效。');
      param[bound] = v;
    }
    if ((param.minimum ?? -Infinity) > (param.maximum ?? Infinity) || (param.minLength ?? 0) > (param.maxLength ?? Infinity))
      throw new Error('参数范围无效。');
    if (schema.enum !== undefined) {
      if (!Array.isArray(schema.enum) || !schema.enum.length || schema.enum.length > 32
          || !schema.enum.every(v => matchesType(v, type) && (typeof v !== 'string' || v.length <= 256)))
        throw new Error('参数枚举无效。');
      param.choices = schema.enum as Scalar[];
    }
    const key = location + ':' + name;
    if (result.has(key)) throw new Error('参数名称重复。');
    result.set(key, param);
  }
  return result;
}

function inspectOperation(document: Obj, paths: Obj, grant: RouteGrant, duplicates: Set<string>): ReadOperation {
  if (!safeRoute(grant.path) || !Object.hasOwn(paths, grant.path)) throw new Error('登记路径在描述中不存在或无效。');
  const pathItem = obj(paths[grant.path]);
  if (!pathItem.get || pathItem.$ref) throw new Error('该路径缺少可直接读取的 GET 操作。');
  const get = obj(pathItem.get);
  if (get.operationId !== grant.operationId || duplicates.has(grant.operationId)) throw new Error('操作编号不匹配或重复。');
  if (get.requestBody || get.callbacks || get.$ref) throw new Error('操作包含额外的请求体、回调或引用。');
  const response = component(obj(get.responses)['200'], 'responses', document);
  if (!Object.hasOwn(obj(response.content), 'application/json')) throw new Error('缺少 200 JSON 响应声明。');
  const merged = new Map([...parameterList(pathItem.parameters, document), ...parameterList(get.parameters, document)]);
  const parameters = [...merged.values()].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  if (parameters.length > 16 || new Set(parameters.map(p => p.name)).size !== parameters.length) throw new Error('参数名称重复或数量超出上限。');
  const segments = grant.path.slice(1).split('/');
  const variables = segments.map(s => placeholder.exec(s)?.[1]).filter((s): s is string => !!s);
  const pathParams = parameters.filter(p => p.location === 'path');
  if (variables.some(v => !pathParams.some(p => p.name === v)) || pathParams.some(p => !variables.includes(p.name)))
    throw new Error('路径模板与参数声明不一致。');
  const competingPaths = variables.length ? Object.keys(paths).filter(path => {
    if (path === grant.path || !safeRoute(path)) return false;
    const other = path.slice(1).split('/');
    return other.length === segments.length && other.every((s, i) => s === segments[i] || placeholder.test(s) || placeholder.test(segments[i]));
  }).sort() : [];
  return { operationId: grant.operationId, path: grant.path, parameters, competingPaths };
}

export function inspectDescription(raw: string | undefined, grants: RouteGrant[]) {
  const operations: ReadOperation[] = [];
  const diagnostics: string[] = [];
  try {
    if (!raw || raw.length > MAX_DESCRIPTION_BYTES || new TextEncoder().encode(raw).length > MAX_DESCRIPTION_BYTES)
      throw new Error('请选择 64 KiB 以内的 OpenAPI JSON 描述。');
    let parsed: unknown;
    try { parsed = JSON.parse(raw.trim()); } catch { throw new Error('JSON 格式无效。'); }
    const document = obj(parsed);
    if (typeof document.openapi !== 'string' || !/^3\.\d+\.\d+$/.test(document.openapi)) throw new Error('需要 OpenAPI 3 描述。');
    const paths = obj(document.paths);
    if (Object.keys(paths).length > 128) throw new Error('描述最多支持 128 个路径。');
    const seen = new Set<string>(), duplicates = new Set<string>();
    const registeredPaths = new Set(grants.map(grant => grant.path));
    let excludedMethods = 0;
    let unregistered = 0;
    for (const [path, item] of Object.entries(paths)) {
      for (const [verb, op] of Object.entries(obj(item))) {
        if (!['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace'].includes(verb)) continue;
        if (verb !== 'get') excludedMethods++;
        else if (!registeredPaths.has(path)) unregistered++;
        const id = obj(op).operationId;
        if (typeof id !== 'string') continue;
        if (seen.has(id)) duplicates.add(id);
        seen.add(id);
      }
    }
    for (const grant of grants) {
      try { operations.push(inspectOperation(document, paths, grant, duplicates)); }
      catch (error) { diagnostics.push(grant.operationId + ' · ' + (error as Error).message); }
    }
    if (unregistered) diagnostics.push('已跳过 ' + unregistered + ' 个未登记的 GET 路径。');
    if (excludedMethods) diagnostics.push('已跳过 ' + excludedMethods + ' 个非 GET 操作。');
  } catch (error) { diagnostics.push((error as Error).message); }
  return { operations, diagnostics };
}
