// ---------------------------------------------------------------------------
// 接口导入导出与互操作引擎：
// 1. Postman Collection v2.1 / v2.0 导入与导出
// 2. Postman Environment 导入与导出
// 3. Swagger 2.0 & OpenAPI 3.0 / 3.1（JSON / YAML）解析、$ref 解引用、示例生成
// 4. 智能 Swagger URL 探测（支持直接 spec 地址、Swagger UI、Knife4j /doc.html、多分组 swagger-resources）
// 5. Swagger 一键新建项目（自动创建 Project + 环境链接 + 接口集合 + 环境变量）
// 6. cURL 命令导入与导出
// ---------------------------------------------------------------------------
import { hasHost, requestHost } from './feeds';
import { parseJsonOrYaml } from './api-yaml';
import {
  buildFinalUrl,
  extractPathParamKeys,
  interpolateVariables,
  resolveEffectiveAuth,
  splitUrlAndQuery,
  type VariableMap,
} from './api-runner';
import {
  HTTP_METHODS,
  newApiCollection,
  newApiEnvironment,
  newApiFolder,
  newApiKv,
  newApiRequest,
  type ApiAuth,
  type ApiBody,
  type ApiCollection,
  type ApiEnvironment,
  type ApiFolderItem,
  type ApiKeyValue,
  type ApiRawLanguage,
  type ApiRequestItem,
  type ApiTreeNode,
  type HttpMethod,
} from './api-types';
import { envTagName, newEnvironment, newLink, newProject } from './vault-ops';
import type { EnvKind, Project } from './types';

/* eslint-disable @typescript-eslint/no-explicit-any */

export type DetectedApiImport =
  | { kind: 'postman-collection'; collection: ApiCollection; environment?: ApiEnvironment }
  | { kind: 'postman-environment'; environment: ApiEnvironment }
  | {
      kind: 'openapi';
      collection: ApiCollection;
      environment?: ApiEnvironment;
      baseUrl?: string;
      title: string;
    }
  | { kind: 'curl'; request: ApiRequestItem };

/** 自动识别并解析任意 Postman Collection / Environment / Swagger / OpenAPI / cURL 文本 */
export function parseAnyApiImport(
  content: string,
  opts: { sourceUrl?: string; fallbackName?: string } = {},
): DetectedApiImport {
  const trimmed = content.replace(/^\uFEFF/, '').trim();
  if (!trimmed) throw new Error('导入内容为空');

  if (/^curl\s+/i.test(trimmed)) {
    return { kind: 'curl', request: parseCurlCommand(trimmed) };
  }

  let doc: any;
  try {
    doc = parseJsonOrYaml(trimmed);
  } catch (e) {
    throw new Error(`无法解析 JSON 或 YAML：${e instanceof Error ? e.message : String(e)}`);
  }

  if (!doc || typeof doc !== 'object') {
    throw new Error('文档结构无效：顶层必须是对象');
  }

  // 1. OpenAPI 3.x / Swagger 2.0
  if (isOpenApiObject(doc)) {
    const res = importOpenApiSpec(doc, opts);
    return {
      kind: 'openapi',
      collection: res.collection,
      environment: res.environment,
      baseUrl: res.baseUrl,
      title: res.title,
    };
  }

  // 2. Postman Environment
  if (isPostmanEnvironmentObject(doc)) {
    return {
      kind: 'postman-environment',
      environment: importPostmanEnvironment(doc, opts.fallbackName),
    };
  }

  // 3. Postman Collection v2.1 / v2.0
  if (isPostmanCollectionObject(doc)) {
    return {
      kind: 'postman-collection',
      collection: importPostmanCollection(doc, opts.fallbackName),
    };
  }

  throw new Error('未识别的接口格式：请提供 Postman Collection/Environment、Swagger 2.0、OpenAPI 3.x 或 cURL 命令');
}

export function isOpenApiObject(doc: any): boolean {
  if (!doc || typeof doc !== 'object') return false;
  return (
    (typeof doc.openapi === 'string' || typeof doc.swagger === 'string') &&
    Boolean(doc.paths || doc.webhooks)
  );
}

export function isPostmanEnvironmentObject(doc: any): boolean {
  if (!doc || typeof doc !== 'object') return false;
  if (doc._postman_variable_scope === 'environment' || doc._postman_variable_scope === 'globals') {
    return true;
  }
  return Array.isArray(doc.values) && typeof doc.name === 'string' && !Array.isArray(doc.item);
}

export function isPostmanCollectionObject(doc: any): boolean {
  if (!doc || typeof doc !== 'object') return false;
  return (
    Array.isArray(doc.item) &&
    (Boolean(doc.info) || typeof doc.name === 'string')
  );
}

// ============================ Postman Collection 导入导出 ============================

const POSTMAN_V21_SCHEMA = 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json';

export function importPostmanCollection(doc: any, fallbackName?: string): ApiCollection {
  const name = String(doc?.info?.name ?? doc?.name ?? fallbackName ?? 'Postman 导入集合').trim();
  const description = extractPostmanDescription(doc?.info?.description ?? doc?.description);
  const variables: ApiKeyValue[] = Array.isArray(doc?.variable)
    ? doc.variable
        .filter((v: any) => v && (v.key || v.id))
        .map((v: any) =>
          newApiKv({
            key: String(v.key ?? v.id ?? '').trim(),
            value: v.value != null ? String(v.value) : '',
            description: extractPostmanDescription(v.description),
            enabled: v.disabled !== true,
          }),
        )
    : [];

  const auth = parsePostmanAuth(doc?.auth, 'none');
  const items = Array.isArray(doc?.item) ? doc.item.map(parsePostmanItem).filter(Boolean) : [];

  return newApiCollection({
    name,
    description,
    auth,
    variables,
    items: items as ApiTreeNode[],
  });
}

function extractPostmanDescription(desc: any): string | undefined {
  if (!desc) return undefined;
  if (typeof desc === 'string') return desc.trim() || undefined;
  if (typeof desc === 'object' && typeof desc.content === 'string') {
    return desc.content.trim() || undefined;
  }
  return undefined;
}

function parsePostmanItem(item: any): ApiTreeNode | null {
  if (!item || typeof item !== 'object') return null;

  // 文件夹节点：含子 item 数组且没有直接 request（或有子 item）
  if (Array.isArray(item.item)) {
    const children = item.item.map(parsePostmanItem).filter(Boolean) as ApiTreeNode[];
    return newApiFolder({
      name: String(item.name ?? '未命名目录'),
      description: extractPostmanDescription(item.description),
      auth: item.auth ? parsePostmanAuth(item.auth, 'inherit') : undefined,
      items: children,
    });
  }

  const reqObj = typeof item.request === 'string' ? { url: item.request, method: 'GET' } : item.request;
  if (!reqObj || typeof reqObj !== 'object') return null;

  const method = normalizeMethod(reqObj.method);
  const { url, queryParams, pathParams } = parsePostmanUrl(reqObj.url);

  const headers: ApiKeyValue[] = Array.isArray(reqObj.header)
    ? reqObj.header
        .filter((h: any) => h && typeof h.key === 'string' && h.key.trim())
        .map((h: any) =>
          newApiKv({
            key: h.key.trim(),
            value: h.value != null ? String(h.value) : '',
            description: extractPostmanDescription(h.description),
            enabled: h.disabled !== true,
          }),
        )
    : [];

  const auth = parsePostmanAuth(reqObj.auth, 'inherit');
  const body = parsePostmanBody(reqObj.body, headers);

  return newApiRequest({
    name: String(item.name ?? (url || '未命名请求')),
    description: extractPostmanDescription(reqObj.description ?? item.description),
    method,
    url,
    queryParams,
    pathParams,
    headers,
    auth,
    body,
  });
}

function parsePostmanUrl(urlField: any): {
  url: string;
  queryParams: ApiKeyValue[];
  pathParams: ApiKeyValue[];
} {
  if (!urlField) return { url: '', queryParams: [], pathParams: [] };
  if (typeof urlField === 'string') {
    const { query } = splitUrlAndQuery(urlField);
    const pathParams = extractPathParamKeys(urlField).map((k) => newApiKv({ key: k, value: '' }));
    return { url: urlField, queryParams: query, pathParams };
  }

  let raw = typeof urlField.raw === 'string' ? urlField.raw.trim() : '';
  if (!raw) {
    const protocol = urlField.protocol ? `${urlField.protocol}://` : '';
    const host = Array.isArray(urlField.host)
      ? urlField.host.join('.')
      : String(urlField.host ?? '');
    const port = urlField.port ? `:${urlField.port}` : '';
    const path = Array.isArray(urlField.path)
      ? '/' + urlField.path.join('/')
      : urlField.path
        ? String(urlField.path)
        : '';
    raw = `${protocol}${host}${port}${path}`;
  }

  const queryParams: ApiKeyValue[] = Array.isArray(urlField.query)
    ? urlField.query
        .filter((q: any) => q && q.key != null)
        .map((q: any) =>
          newApiKv({
            key: String(q.key),
            value: q.value != null ? String(q.value) : '',
            description: extractPostmanDescription(q.description),
            enabled: q.disabled !== true,
          }),
        )
    : splitUrlAndQuery(raw).query;

  const varByKey = new Map<string, { value: string; description?: string }>();
  if (Array.isArray(urlField.variable)) {
    for (const v of urlField.variable) {
      if (v && v.key) {
        varByKey.set(String(v.key), {
          value: v.value != null ? String(v.value) : '',
          description: extractPostmanDescription(v.description),
        });
      }
    }
  }
  const detectedKeys = extractPathParamKeys(raw);
  for (const k of varByKey.keys()) {
    if (!detectedKeys.includes(k)) detectedKeys.push(k);
  }
  const pathParams = detectedKeys.map((k) => {
    const meta = varByKey.get(k);
    return newApiKv({
      key: k,
      value: meta?.value ?? '',
      description: meta?.description,
      enabled: true,
    });
  });

  return { url: raw, queryParams, pathParams };
}

function readPostmanAuthAttr(listOrObj: any, key: string): string {
  if (!listOrObj) return '';
  if (Array.isArray(listOrObj)) {
    const hit = listOrObj.find((x: any) => x && x.key === key);
    return hit?.value != null ? String(hit.value) : '';
  }
  if (typeof listOrObj === 'object' && listOrObj[key] != null) {
    return String(listOrObj[key]);
  }
  return '';
}

function parsePostmanAuth(auth: any, fallback: 'inherit' | 'none'): ApiAuth {
  if (!auth || typeof auth !== 'object' || !auth.type) return { type: fallback };
  const t = String(auth.type).toLowerCase();
  if (t === 'noauth') return { type: 'none' };
  if (t === 'bearer') {
    return {
      type: 'bearer',
      token: readPostmanAuthAttr(auth.bearer, 'token'),
    };
  }
  if (t === 'basic') {
    return {
      type: 'basic',
      username: readPostmanAuthAttr(auth.basic, 'username'),
      password: readPostmanAuthAttr(auth.basic, 'password'),
    };
  }
  if (t === 'apikey') {
    const where = readPostmanAuthAttr(auth.apikey, 'in').toLowerCase();
    return {
      type: 'apikey',
      key: readPostmanAuthAttr(auth.apikey, 'key'),
      value: readPostmanAuthAttr(auth.apikey, 'value'),
      in: where === 'query' ? 'query' : 'header',
    };
  }
  return { type: fallback };
}

function parsePostmanBody(body: any, headers: ApiKeyValue[]): ApiBody {
  if (!body || typeof body !== 'object' || !body.mode) return { mode: 'none' };
  const mode = String(body.mode).toLowerCase();
  if (mode === 'raw') {
    const raw = typeof body.raw === 'string' ? body.raw : '';
    const langHint = String(body.options?.raw?.language ?? '').toLowerCase();
    const ctHeader =
      headers.find((h) => h.enabled && h.key.toLowerCase() === 'content-type')?.value.toLowerCase() ??
      '';
    const isJson =
      langHint === 'json' ||
      ctHeader.includes('json') ||
      (raw.trim().startsWith('{') || raw.trim().startsWith('['));
    if (isJson) {
      return { mode: 'json', raw, rawLanguage: 'json' };
    }
    const rawLanguage: ApiRawLanguage =
      langHint === 'xml' || ctHeader.includes('xml')
        ? 'xml'
        : langHint === 'html' || ctHeader.includes('html')
          ? 'html'
          : langHint === 'javascript'
            ? 'javascript'
            : 'text';
    return { mode: 'raw', raw, rawLanguage };
  }
  if (mode === 'urlencoded') {
    const rows = Array.isArray(body.urlencoded)
      ? body.urlencoded.map((r: any) =>
          newApiKv({
            key: String(r?.key ?? ''),
            value: r?.value != null ? String(r.value) : '',
            description: extractPostmanDescription(r?.description),
            enabled: r?.disabled !== true,
          }),
        )
      : [];
    return { mode: 'urlencoded', urlencoded: rows };
  }
  if (mode === 'formdata') {
    const rows = Array.isArray(body.formdata)
      ? body.formdata.map((r: any) =>
          newApiKv({
            key: String(r?.key ?? ''),
            value: r?.value != null ? String(r.value) : '',
            description: extractPostmanDescription(r?.description),
            enabled: r?.disabled !== true,
            fieldType: r?.type === 'file' ? 'file' : 'text',
          }),
        )
      : [];
    return { mode: 'form-data', formData: rows };
  }
  return { mode: 'none' };
}

/** 导出为标准 Postman Collection v2.1.0 JSON 对象 */
export function exportPostmanCollection(collection: ApiCollection): Record<string, unknown> {
  const out: Record<string, unknown> = {
    info: {
      _postman_id: collection.id,
      name: collection.name,
      ...(collection.description ? { description: collection.description } : {}),
      schema: POSTMAN_V21_SCHEMA,
    },
    item: collection.items.map(serializePostmanNode),
  };

  const auth = serializePostmanAuth(collection.auth);
  if (auth) out.auth = auth;

  if (collection.variables.length > 0) {
    out.variable = collection.variables
      .filter((v) => v.key.trim())
      .map((v) => ({
        key: v.key.trim(),
        value: v.value,
        type: 'string',
        ...(v.description ? { description: v.description } : {}),
        ...(v.enabled ? {} : { disabled: true }),
      }));
  }

  return out;
}

function serializePostmanNode(node: ApiTreeNode): Record<string, unknown> {
  if (node.kind === 'folder') {
    return {
      name: node.name,
      ...(node.description ? { description: node.description } : {}),
      ...(node.auth && node.auth.type !== 'inherit' ? { auth: serializePostmanAuth(node.auth) } : {}),
      item: node.items.map(serializePostmanNode),
    };
  }

  const req = node;
  const requestObj: Record<string, unknown> = {
    method: req.method,
    header: req.headers
      .filter((h) => h.key.trim())
      .map((h) => ({
        key: h.key.trim(),
        value: h.value,
        type: 'text',
        ...(h.description ? { description: h.description } : {}),
        ...(h.enabled ? {} : { disabled: true }),
      })),
    url: serializePostmanUrl(req),
  };

  if (req.description) requestObj.description = req.description;
  const auth = serializePostmanAuth(req.auth);
  if (auth) requestObj.auth = auth;
  const body = serializePostmanBody(req.body);
  if (body) requestObj.body = body;

  return {
    name: req.name,
    request: requestObj,
    response: [],
  };
}

function serializePostmanUrl(req: ApiRequestItem): Record<string, unknown> {
  const raw = req.url;
  const baseWithoutQuery = raw.split('?')[0] ?? raw;
  const hostAndPath = baseWithoutQuery.replace(/^[a-zA-Z]+:\/\//, '');
  const slashIdx = hostAndPath.indexOf('/');
  const hostPart = slashIdx >= 0 ? hostAndPath.slice(0, slashIdx) : hostAndPath;
  const pathPart = slashIdx >= 0 ? hostAndPath.slice(slashIdx + 1) : '';
  const protoMatch = baseWithoutQuery.match(/^([a-zA-Z]+):\/\//);

  const out: Record<string, unknown> = {
    raw,
    ...(protoMatch ? { protocol: protoMatch[1] } : {}),
    host: hostPart ? (hostPart.startsWith('{{') ? [hostPart] : hostPart.split('.')) : [],
    path: pathPart ? pathPart.split('/') : [],
  };

  if (req.queryParams.length > 0) {
    out.query = req.queryParams
      .filter((q) => q.key.trim())
      .map((q) => ({
        key: q.key.trim(),
        value: q.value,
        ...(q.description ? { description: q.description } : {}),
        ...(q.enabled ? {} : { disabled: true }),
      }));
  }
  if (req.pathParams.length > 0) {
    out.variable = req.pathParams
      .filter((p) => p.key.trim())
      .map((p) => ({
        key: p.key.trim(),
        value: p.value,
        ...(p.description ? { description: p.description } : {}),
      }));
  }
  return out;
}

function serializePostmanAuth(auth?: ApiAuth): Record<string, unknown> | undefined {
  if (!auth || auth.type === 'inherit') return undefined;
  if (auth.type === 'none') return { type: 'noauth' };
  if (auth.type === 'bearer') {
    return {
      type: 'bearer',
      bearer: [{ key: 'token', value: auth.token, type: 'string' }],
    };
  }
  if (auth.type === 'basic') {
    return {
      type: 'basic',
      basic: [
        { key: 'username', value: auth.username, type: 'string' },
        { key: 'password', value: auth.password, type: 'string' },
      ],
    };
  }
  return {
    type: 'apikey',
    apikey: [
      { key: 'key', value: auth.key, type: 'string' },
      { key: 'value', value: auth.value, type: 'string' },
      { key: 'in', value: auth.in, type: 'string' },
    ],
  };
}

function serializePostmanBody(body: ApiBody): Record<string, unknown> | undefined {
  if (body.mode === 'none') return undefined;
  if (body.mode === 'json') {
    return {
      mode: 'raw',
      raw: body.raw ?? '',
      options: { raw: { language: 'json' } },
    };
  }
  if (body.mode === 'raw') {
    return {
      mode: 'raw',
      raw: body.raw ?? '',
      options: { raw: { language: body.rawLanguage ?? 'text' } },
    };
  }
  if (body.mode === 'urlencoded') {
    return {
      mode: 'urlencoded',
      urlencoded: (body.urlencoded ?? [])
        .filter((r) => r.key.trim())
        .map((r) => ({
          key: r.key.trim(),
          value: r.value,
          type: 'text',
          ...(r.description ? { description: r.description } : {}),
          ...(r.enabled ? {} : { disabled: true }),
        })),
    };
  }
  if (body.mode === 'form-data') {
    return {
      mode: 'formdata',
      formdata: (body.formData ?? [])
        .filter((r) => r.key.trim())
        .map((r) => ({
          key: r.key.trim(),
          value: r.value,
          type: r.fieldType === 'file' ? 'file' : 'text',
          ...(r.description ? { description: r.description } : {}),
          ...(r.enabled ? {} : { disabled: true }),
        })),
    };
  }
  return undefined;
}

// ============================ Postman Environment 导入导出 ============================

export function importPostmanEnvironment(doc: any, fallbackName?: string): ApiEnvironment {
  const name = String(doc?.name ?? fallbackName ?? '导入环境').trim();
  const values: ApiKeyValue[] = Array.isArray(doc?.values)
    ? doc.values
        .filter((v: any) => v && v.key)
        .map((v: any) =>
          newApiKv({
            key: String(v.key).trim(),
            value: v.value != null ? String(v.value) : '',
            enabled: v.enabled !== false,
          }),
        )
    : [];
  return newApiEnvironment({ name, variables: values });
}

export function exportPostmanEnvironment(env: ApiEnvironment): Record<string, unknown> {
  return {
    id: env.id,
    name: env.name,
    values: env.variables
      .filter((v) => v.key.trim())
      .map((v) => ({
        key: v.key.trim(),
        value: v.value,
        type: 'default',
        enabled: v.enabled,
      })),
    _postman_variable_scope: 'environment',
    _postman_exported_at: new Date().toISOString(),
    _postman_exported_using: 'ProjectEnvManager',
  };
}

// ============================ Swagger 2.0 / OpenAPI 3.x 导入 ============================

export interface OpenApiImportResult {
  title: string;
  description?: string;
  baseUrl: string;
  collection: ApiCollection;
  environment?: ApiEnvironment;
}

export function importOpenApiSpec(
  spec: any,
  opts: { sourceUrl?: string; fallbackName?: string; projectId?: string } = {},
): OpenApiImportResult {
  if (!isOpenApiObject(spec)) {
    throw new Error('不是有效的 Swagger 2.0 或 OpenAPI 3.x 文档');
  }

  const title =
    String(spec?.info?.title ?? opts.fallbackName ?? '').trim() ||
    (opts.sourceUrl ? hostFromUrl(opts.sourceUrl) : '') ||
    'OpenAPI 接口集合';
  const description = typeof spec?.info?.description === 'string' ? spec.info.description.trim() : undefined;

  const baseUrl = resolveOpenApiBaseUrl(spec, opts.sourceUrl);
  const { auth: defaultAuth, authVars } = inferOpenApiAuth(spec);

  // 顶层 tags 顺序与描述
  const tagDesc = new Map<string, string>();
  const folderMap = new Map<string, ApiFolderItem>();
  if (Array.isArray(spec.tags)) {
    for (const tag of spec.tags) {
      if (tag?.name) {
        const tName = String(tag.name).trim();
        const tDesc = typeof tag.description === 'string' ? tag.description.trim() : undefined;
        if (tDesc) tagDesc.set(tName, tDesc);
      }
    }
  }

  const rootRequests: ApiRequestItem[] = [];
  const paths = spec.paths && typeof spec.paths === 'object' ? spec.paths : {};
  const validMethods = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

  for (const [rawPath, pathItemRaw] of Object.entries(paths)) {
    const pathItem = deref(spec, pathItemRaw);
    if (!pathItem || typeof pathItem !== 'object') continue;
    const sharedParams = Array.isArray(pathItem.parameters) ? pathItem.parameters : [];

    for (const [mKey, opRaw] of Object.entries(pathItem)) {
      if (!validMethods.has(mKey.toLowerCase())) continue;
      const op = deref(spec, opRaw);
      if (!op || typeof op !== 'object') continue;

      const method = normalizeMethod(mKey);
      const req = buildRequestFromOperation(spec, rawPath, method, op, sharedParams);

      const tagName = Array.isArray(op.tags) && op.tags[0] ? String(op.tags[0]).trim() : '';
      if (tagName) {
        let folder = folderMap.get(tagName);
        if (!folder) {
          folder = newApiFolder({
            name: tagName,
            description: tagDesc.get(tagName),
            items: [],
          });
          folderMap.set(tagName, folder);
        }
        folder.items.push(req);
      } else {
        rootRequests.push(req);
      }
    }
  }

  const items: ApiTreeNode[] = [
    ...[...folderMap.values()].filter((f) => f.items.length > 0),
    ...rootRequests,
  ];

  const colVars: ApiKeyValue[] = [
    newApiKv({
      key: 'baseUrl',
      value: baseUrl || 'http://localhost:8080',
      description: '服务基础地址',
      enabled: true,
    }),
    ...authVars,
  ];

  const collection = newApiCollection({
    name: title,
    description,
    projectId: opts.projectId,
    swaggerSourceUrl: opts.sourceUrl,
    auth: defaultAuth,
    variables: colVars,
    items,
  });

  const environment = baseUrl
    ? newApiEnvironment({
        name: `${title} · ${inferEnvLabel(baseUrl)}`,
        projectId: opts.projectId,
        variables: colVars.map((v) => ({ ...v, id: crypto.randomUUID() })),
      })
    : undefined;

  return {
    title,
    description,
    baseUrl,
    collection,
    environment,
  };
}

function resolveOpenApiBaseUrl(spec: any, sourceUrl?: string): string {
  const srcOrigin = sourceUrl ? safeOrigin(sourceUrl) : '';

  // OpenAPI 3.x: servers
  if (Array.isArray(spec.servers) && spec.servers.length > 0) {
    const srv = spec.servers[0];
    let u = String(srv?.url ?? '').trim();
    if (u && srv?.variables && typeof srv.variables === 'object') {
      u = u.replace(/\{([^}]+)\}/g, (full, k: string) => {
        const def = srv.variables[k]?.default;
        return def != null ? String(def) : full;
      });
    }
    if (u) {
      if (/^https?:\/\//i.test(u)) return trimTrailingSlash(u);
      if (u.startsWith('//') && sourceUrl) {
        const proto = new URL(sourceUrl).protocol;
        return trimTrailingSlash(`${proto}${u}`);
      }
      if (srcOrigin) {
        try {
          return trimTrailingSlash(new URL(u, srcOrigin).toString());
        } catch {
          return trimTrailingSlash(srcOrigin + (u.startsWith('/') ? u : `/${u}`));
        }
      }
      return trimTrailingSlash(u);
    }
  }

  // Swagger 2.0: schemes + host + basePath
  if (spec.swagger) {
    const schemes: string[] = Array.isArray(spec.schemes) ? spec.schemes : [];
    const srcProto = sourceUrl ? safeProtocol(sourceUrl) : '';
    const scheme = schemes[0] || srcProto || 'http';
    const host = typeof spec.host === 'string' ? spec.host.trim() : '';
    const basePath = typeof spec.basePath === 'string' ? spec.basePath.trim() : '';
    const cleanBase = basePath === '/' ? '' : basePath;
    if (host) {
      return trimTrailingSlash(`${scheme}://${host}${cleanBase.startsWith('/') || !cleanBase ? cleanBase : '/' + cleanBase}`);
    }
    if (srcOrigin) {
      return trimTrailingSlash(`${srcOrigin}${cleanBase.startsWith('/') || !cleanBase ? cleanBase : '/' + cleanBase}`);
    }
  }

  if (srcOrigin) return trimTrailingSlash(srcOrigin);
  return '';
}

function inferOpenApiAuth(spec: any): { auth: ApiAuth; authVars: ApiKeyValue[] } {
  const schemes =
    spec?.components?.securitySchemes ??
    spec?.securityDefinitions ??
    null;
  if (!schemes || typeof schemes !== 'object') {
    return { auth: { type: 'none' }, authVars: [] };
  }

  for (const [, rawDef] of Object.entries(schemes)) {
    const def = deref(spec, rawDef);
    if (!def || typeof def !== 'object') continue;
    const t = String(def.type ?? '').toLowerCase();
    if (t === 'http') {
      const scheme = String(def.scheme ?? '').toLowerCase();
      if (scheme === 'bearer') {
        return {
          auth: { type: 'bearer', token: '{{token}}' },
          authVars: [newApiKv({ key: 'token', value: '', description: 'Bearer 访问令牌', enabled: true })],
        };
      }
      if (scheme === 'basic') {
        return {
          auth: { type: 'basic', username: '{{username}}', password: '{{password}}' },
          authVars: [
            newApiKv({ key: 'username', value: '', enabled: true }),
            newApiKv({ key: 'password', value: '', enabled: true }),
          ],
        };
      }
    }
    if (t === 'basic') {
      return {
        auth: { type: 'basic', username: '{{username}}', password: '{{password}}' },
        authVars: [
          newApiKv({ key: 'username', value: '', enabled: true }),
          newApiKv({ key: 'password', value: '', enabled: true }),
        ],
      };
    }
    if (t === 'apikey') {
      const headerName = String(def.name ?? 'Authorization').trim();
      const where = String(def.in ?? 'header').toLowerCase();
      if (headerName.toLowerCase() === 'authorization') {
        return {
          auth: { type: 'bearer', token: '{{token}}' },
          authVars: [newApiKv({ key: 'token', value: '', description: 'Authorization 令牌', enabled: true })],
        };
      }
      return {
        auth: {
          type: 'apikey',
          key: headerName,
          value: '{{apiKey}}',
          in: where === 'query' ? 'query' : 'header',
        },
        authVars: [newApiKv({ key: 'apiKey', value: '', description: headerName, enabled: true })],
      };
    }
  }

  return { auth: { type: 'none' }, authVars: [] };
}

function buildRequestFromOperation(
  spec: any,
  rawPath: string,
  method: HttpMethod,
  op: any,
  sharedParams: any[],
): ApiRequestItem {
  const cleanPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  const url = `{{baseUrl}}${cleanPath}`;
  const name =
    String(op.summary ?? '').trim() ||
    String(op.operationId ?? '').trim() ||
    `${method} ${cleanPath}`;
  const description = typeof op.description === 'string' ? op.description.trim() : undefined;

  // 合并 path 级与 operation 级参数（同名+同位置以 operation 级覆盖）
  const mergedParams = new Map<string, any>();
  for (const pRaw of [...sharedParams, ...(Array.isArray(op.parameters) ? op.parameters : [])]) {
    const p = deref(spec, pRaw);
    if (p && p.name && p.in) {
      mergedParams.set(`${p.in}:${p.name}`, p);
    }
  }

  const queryParams: ApiKeyValue[] = [];
  const pathParams: ApiKeyValue[] = [];
  const headers: ApiKeyValue[] = [];
  const formDataRows: ApiKeyValue[] = [];
  let swagger2BodySchema: any = null;

  for (const p of mergedParams.values()) {
    const where = String(p.in).toLowerCase();
    const pSchema = p.schema ? deref(spec, p.schema) : p;
    const sample = sampleScalarString(spec, p, pSchema);
    const desc = typeof p.description === 'string' ? p.description.trim() : undefined;
    const required = p.required === true;

    if (where === 'query') {
      queryParams.push(
        newApiKv({
          key: String(p.name),
          value: sample,
          description: desc,
          enabled: required || sample !== '',
        }),
      );
    } else if (where === 'path') {
      pathParams.push(
        newApiKv({
          key: String(p.name),
          value: sample,
          description: desc,
          enabled: true,
        }),
      );
    } else if (where === 'header') {
      headers.push(
        newApiKv({
          key: String(p.name),
          value: sample,
          description: desc,
          enabled: required || sample !== '',
        }),
      );
    } else if (where === 'formdata') {
      const isFile = String(p.type ?? pSchema?.format ?? '').toLowerCase() === 'file' || pSchema?.format === 'binary';
      formDataRows.push(
        newApiKv({
          key: String(p.name),
          value: isFile ? '' : sample,
          description: desc,
          enabled: true,
          fieldType: isFile ? 'file' : 'text',
        }),
      );
    } else if (where === 'body' && p.schema) {
      swagger2BodySchema = p.schema;
    }
  }

  // 补齐 URL 模板里出现但未在 parameters 声明的路径参数
  for (const k of extractPathParamKeys(cleanPath)) {
    if (!pathParams.some((p) => p.key === k)) {
      pathParams.push(newApiKv({ key: k, value: '', enabled: true }));
    }
  }

  // 构建请求体（OpenAPI 3.x requestBody 优先，其次 Swagger 2.0 in:body / in:formData）
  let body: ApiBody = { mode: 'none' };
  if (op.requestBody) {
    const rb = deref(spec, op.requestBody);
    body = buildBodyFromOpenApi3RequestBody(spec, rb, headers);
  } else if (swagger2BodySchema) {
    const consumes: string[] = Array.isArray(op.consumes)
      ? op.consumes
      : Array.isArray(spec.consumes)
        ? spec.consumes
        : [];
    const example = generateSchemaExample(spec, swagger2BodySchema, new Set(), 0);
    if (consumes.some((c) => c.includes('x-www-form-urlencoded')) && example && typeof example === 'object' && !Array.isArray(example)) {
      body = {
        mode: 'urlencoded',
        urlencoded: Object.entries(example as Record<string, unknown>).map(([k, v]) =>
          newApiKv({ key: k, value: v == null ? '' : String(v), enabled: true }),
        ),
      };
    } else {
      body = {
        mode: 'json',
        rawLanguage: 'json',
        raw: example !== undefined ? JSON.stringify(example, null, 2) : '{}',
      };
    }
  } else if (formDataRows.length > 0) {
    const consumes: string[] = Array.isArray(op.consumes)
      ? op.consumes
      : Array.isArray(spec.consumes)
        ? spec.consumes
        : [];
    if (
      consumes.some((c) => c.includes('x-www-form-urlencoded')) &&
      formDataRows.every((r) => r.fieldType !== 'file')
    ) {
      body = { mode: 'urlencoded', urlencoded: formDataRows };
    } else {
      body = { mode: 'form-data', formData: formDataRows };
    }
  }

  // operation 显式 security: [] 表示免认证
  const auth: ApiAuth =
    Array.isArray(op.security) && op.security.length === 0 ? { type: 'none' } : { type: 'inherit' };

  return newApiRequest({
    name,
    description,
    method,
    url,
    queryParams,
    pathParams,
    headers,
    auth,
    body,
  });
}

function buildBodyFromOpenApi3RequestBody(spec: any, rb: any, headers: ApiKeyValue[]): ApiBody {
  const content = rb?.content;
  if (!content || typeof content !== 'object') return { mode: 'none' };

  const mimeKeys = Object.keys(content);
  const jsonMime = mimeKeys.find((k) => k.toLowerCase().includes('json'));
  if (jsonMime) {
    const media = content[jsonMime];
    const ex = extractMediaExample(spec, media);
    return {
      mode: 'json',
      rawLanguage: 'json',
      raw: typeof ex === 'string' ? ex : JSON.stringify(ex ?? {}, null, 2),
    };
  }

  const formMime = mimeKeys.find((k) => k.toLowerCase().includes('multipart/form-data'));
  if (formMime) {
    const media = content[formMime];
    const schema = deref(spec, media?.schema);
    const props = collectObjectProperties(spec, schema);
    return {
      mode: 'form-data',
      formData: Object.entries(props).map(([k, propRaw]) => {
        const prop = deref(spec, propRaw);
        const isFile = prop?.format === 'binary' || prop?.type === 'file';
        return newApiKv({
          key: k,
          value: isFile ? '' : sampleScalarString(spec, prop, prop),
          description: typeof prop?.description === 'string' ? prop.description : undefined,
          enabled: true,
          fieldType: isFile ? 'file' : 'text',
        });
      }),
    };
  }

  const urlencMime = mimeKeys.find((k) => k.toLowerCase().includes('x-www-form-urlencoded'));
  if (urlencMime) {
    const media = content[urlencMime];
    const schema = deref(spec, media?.schema);
    const props = collectObjectProperties(spec, schema);
    return {
      mode: 'urlencoded',
      urlencoded: Object.entries(props).map(([k, propRaw]) => {
        const prop = deref(spec, propRaw);
        return newApiKv({
          key: k,
          value: sampleScalarString(spec, prop, prop),
          description: typeof prop?.description === 'string' ? prop.description : undefined,
          enabled: true,
        });
      }),
    };
  }

  const firstMime = mimeKeys[0];
  if (firstMime) {
    const media = content[firstMime];
    const ex = extractMediaExample(spec, media);
    if (!headers.some((h) => h.key.toLowerCase() === 'content-type')) {
      headers.push(newApiKv({ key: 'Content-Type', value: firstMime, enabled: true }));
    }
    const isXml = firstMime.toLowerCase().includes('xml');
    return {
      mode: 'raw',
      rawLanguage: isXml ? 'xml' : 'text',
      raw: ex == null ? '' : typeof ex === 'string' ? ex : JSON.stringify(ex, null, 2),
    };
  }

  return { mode: 'none' };
}

function extractMediaExample(spec: any, media: any): unknown {
  if (!media || typeof media !== 'object') return {};
  if (media.example !== undefined) return media.example;
  if (media.examples && typeof media.examples === 'object') {
    const firstKey = Object.keys(media.examples)[0];
    if (firstKey) {
      const exObj = deref(spec, media.examples[firstKey]);
      if (exObj?.value !== undefined) return exObj.value;
    }
  }
  if (media.schema) {
    return generateSchemaExample(spec, media.schema, new Set(), 0);
  }
  return {};
}

function deref(spec: any, node: any, seen = new Set<string>()): any {
  if (!node || typeof node !== 'object') return node;
  const ref = node.$ref;
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return node;
  if (seen.has(ref)) return {};
  seen.add(ref);

  const parts = ref
    .slice(2)
    .split('/')
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur: any = spec;
  for (const seg of parts) {
    if (!cur || typeof cur !== 'object') return {};
    cur = cur[seg];
  }
  return deref(spec, cur, seen);
}

function collectObjectProperties(spec: any, rawSchema: any, seen = new Set<string>()): Record<string, any> {
  const schema = deref(spec, rawSchema, seen);
  if (!schema || typeof schema !== 'object') return {};
  const props: Record<string, any> = {};
  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      Object.assign(props, collectObjectProperties(spec, sub, new Set(seen)));
    }
  }
  if (schema.properties && typeof schema.properties === 'object') {
    Object.assign(props, schema.properties);
  }
  return props;
}

function generateSchemaExample(
  spec: any,
  rawSchema: any,
  visited: Set<string>,
  depth: number,
): unknown {
  if (!rawSchema || typeof rawSchema !== 'object' || depth > 5) return {};
  if (typeof rawSchema.$ref === 'string') {
    if (visited.has(rawSchema.$ref)) return {};
    const nextVisited = new Set(visited);
    nextVisited.add(rawSchema.$ref);
    const target = deref(spec, rawSchema);
    return generateSchemaExample(spec, target, nextVisited, depth + 1);
  }

  if (rawSchema.example !== undefined) return rawSchema.example;
  if (rawSchema.default !== undefined) return rawSchema.default;
  if (Array.isArray(rawSchema.enum) && rawSchema.enum.length > 0) return rawSchema.enum[0];

  if (Array.isArray(rawSchema.allOf) && rawSchema.allOf.length > 0) {
    const merged: Record<string, unknown> = {};
    for (const sub of rawSchema.allOf) {
      const val = generateSchemaExample(spec, sub, visited, depth + 1);
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        Object.assign(merged, val);
      }
    }
    return merged;
  }

  const union = rawSchema.oneOf ?? rawSchema.anyOf;
  if (Array.isArray(union) && union.length > 0) {
    return generateSchemaExample(spec, union[0], visited, depth + 1);
  }

  const rawType = Array.isArray(rawSchema.type)
    ? rawSchema.type.find((t: string) => t !== 'null') ?? rawSchema.type[0]
    : rawSchema.type;
  const type = String(rawType ?? (rawSchema.properties ? 'object' : rawSchema.items ? 'array' : 'string')).toLowerCase();

  if (type === 'object') {
    const out: Record<string, unknown> = {};
    const props = rawSchema.properties;
    if (props && typeof props === 'object') {
      for (const [k, propSchema] of Object.entries(props)) {
        out[k] = generateSchemaExample(spec, propSchema, visited, depth + 1);
      }
    }
    return out;
  }

  if (type === 'array') {
    if (!rawSchema.items) return [];
    return [generateSchemaExample(spec, rawSchema.items, visited, depth + 1)];
  }

  if (type === 'integer' || type === 'number') return 0;
  if (type === 'boolean') return false;

  const fmt = String(rawSchema.format ?? '').toLowerCase();
  if (fmt === 'date-time') return '2026-01-01T00:00:00Z';
  if (fmt === 'date') return '2026-01-01';
  if (fmt === 'uuid') return '00000000-0000-0000-0000-000000000000';
  if (fmt === 'email') return 'user@example.com';
  if (fmt === 'uri' || fmt === 'url') return 'https://example.com';
  return '';
}

function sampleScalarString(spec: any, param: any, schema: any): string {
  const s = deref(spec, schema);
  const v =
    param?.example ??
    param?.default ??
    s?.example ??
    s?.default ??
    (Array.isArray(s?.enum) ? s.enum[0] : undefined);
  return v !== undefined && v !== null ? String(v) : '';
}

// ============================ 智能 Swagger URL 探测与一键建项 ============================

export interface FetchedSwaggerResult extends OpenApiImportResult {
  /** 实际命中的底层 OpenAPI/Swagger 文档地址（多分组时为入口地址） */
  resolvedSpecUrl: string;
  /** 多分组聚合时记录分组数量 */
  groupCount?: number;
}

/** 判断某个浏览器标签页 URL / 标题是否像 Swagger UI / Knife4j / OpenAPI 文档页（供 Popup 智能感知提示） */
export function looksLikeSwaggerDocPage(url?: string, title?: string): boolean {
  if (!url || !/^https?:\/\//i.test(url)) return false;
  try {
    const u = new URL(url);
    const pathAndQuery = `${u.pathname}${u.search}${u.hash}`.toLowerCase();
    if (
      /(\/swagger-ui|\/doc\.html|\/v2\/api-docs|\/v3\/api-docs|\/swagger\.json|\/swagger\.ya?ml|\/openapi\.json|\/openapi\.ya?ml|\/api-docs\b|\/redoc\b|\/scalar\b)/i.test(
        pathAndQuery,
      )
    ) {
      return true;
    }
    const t = (title ?? '').toLowerCase();
    return /(swagger\s*ui|knife4j|openapi\s*documentation|api\s*documentation.*swagger)/i.test(t);
  } catch {
    return false;
  }
}

/**
 * 给定用户输入的任意 Swagger/OpenAPI 链接（支持直接 JSON/YAML 地址，也支持
 * Swagger UI `/swagger-ui/index.html`、Knife4j `/doc.html`、多分组 `/swagger-resources`），
 * 自动申请域名授权、探测真实文档并解析为完整的接口集合与环境变量。
 */
export async function fetchSwaggerFromUrl(
  inputUrl: string,
  opts: {
    projectId?: string;
    customHeaders?: Record<string, string>;
    skipPermissionCheck?: boolean;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<FetchedSwaggerResult> {
  let cleanUrl = inputUrl.trim();
  if (!cleanUrl) throw new Error('请输入 Swagger / OpenAPI 链接地址');
  if (!/^https?:\/\//i.test(cleanUrl)) {
    const isLocal = /^(localhost|127\.|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(cleanUrl);
    cleanUrl = `${isLocal ? 'http' : 'https'}://${cleanUrl}`;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(cleanUrl);
  } catch {
    throw new Error('Swagger 链接格式不合法');
  }

  if (!opts.skipPermissionCheck) {
    const granted = (await hasHost(cleanUrl)) || (await requestHost(cleanUrl));
    if (!granted) {
      throw new Error(`未授权访问 ${parsedUrl.origin}`);
    }
  }

  const doFetch = opts.fetchImpl ?? fetch;
  const reqHeaders: Record<string, string> = {
    Accept: 'application/json, application/yaml, text/yaml, */*',
    ...(opts.customHeaders ?? {}),
  };

  const tryFetchText = async (targetUrl: string): Promise<{ ok: boolean; text: string; url: string }> => {
    try {
      const targetOrigin = new URL(targetUrl).origin;
      if (!opts.skipPermissionCheck && targetOrigin !== parsedUrl.origin) {
        const ok = (await hasHost(targetUrl)) || (await requestHost(targetUrl));
        if (!ok) return { ok: false, text: '', url: targetUrl };
      }
      const r = await doFetch(targetUrl, {
        headers: reqHeaders,
        credentials: 'include',
        signal: AbortSignal.timeout(15_000),
      });
      if (!r.ok) return { ok: false, text: '', url: targetUrl };
      return { ok: true, text: await r.text(), url: r.url || targetUrl };
    } catch {
      return { ok: false, text: '', url: targetUrl };
    }
  };

  const parseSpecOrGroups = async (
    rawText: string,
    fromUrl: string,
  ): Promise<FetchedSwaggerResult | null> => {
    const trimmed = rawText.trim();
    if (!trimmed || /^<!doctype\s+html|^<html\b/i.test(trimmed)) return null;

    let doc: any;
    try {
      doc = parseJsonOrYaml(trimmed);
    } catch {
      return null;
    }
    if (!doc || typeof doc !== 'object') return null;

    // 直接命中单份 OpenAPI / Swagger 文档
    if (isOpenApiObject(doc)) {
      const imported = importOpenApiSpec(doc, {
        sourceUrl: fromUrl,
        projectId: opts.projectId,
      });
      return { ...imported, resolvedSpecUrl: fromUrl };
    }

    // 命中 Springfox / Knife4j / SpringDoc 多分组配置（swagger-resources 或 swagger-config）
    const groupRefs = extractSwaggerGroups(doc, fromUrl);
    if (groupRefs.length > 0) {
      return loadMultiGroupSwagger(groupRefs, fromUrl, tryFetchText, opts.projectId);
    }

    return null;
  };

  // 第一步：如果 URL query 自带 ?url=... 或 ?configUrl=...（常见于 Swagger UI 链接），优先把该参数加入首选候选
  const candidates: string[] = [];
  const pushCandidate = (u: string) => {
    if (u && !candidates.includes(u)) candidates.push(u);
  };

  const explicitSpecParam = parsedUrl.searchParams.get('url');
  const explicitConfigParam = parsedUrl.searchParams.get('configUrl');
  if (explicitSpecParam) pushCandidate(resolveRelativeUrl(explicitSpecParam, cleanUrl));
  if (explicitConfigParam) pushCandidate(resolveRelativeUrl(explicitConfigParam, cleanUrl));

  // 判断当前 URL 本身是不是明显的 UI HTML 页
  const looksUiHtml = /(\/doc\.html|\/swagger-ui(?:\/index\.html|\.html|\/)?)$/i.test(
    parsedUrl.pathname,
  );
  if (!looksUiHtml) pushCandidate(cleanUrl);

  // 推导上下文根路径（例如 http://ip:8080/prod-api/doc.html -> http://ip:8080/prod-api 与 http://ip:8080）
  const contextBases = deriveSwaggerContextBases(parsedUrl);
  const standardProbes = [
    '/v3/api-docs/swagger-config',
    '/swagger-resources',
    '/v3/api-docs',
    '/v2/api-docs',
    '/openapi.json',
    '/swagger.json',
    '/swagger/v1/swagger.json',
    '/api-docs',
    '/openapi.yaml',
    '/swagger.yaml',
  ];

  // 先尝试直接地址（如果不是明显 UI 页）
  for (const c of [...candidates]) {
    const fetched = await tryFetchText(c);
    if (!fetched.ok) continue;
    const hit = await parseSpecOrGroups(fetched.text, fetched.url);
    if (hit) return hit;
    // 如果返回了 HTML，尝试从 HTML 脚本提取自定义 spec url / configUrl
    for (const extracted of extractSpecUrlsFromHtml(fetched.text, fetched.url)) {
      pushCandidate(extracted);
    }
  }

  // 如果输入的本身就是 doc.html / swagger-ui，也抓取一下 HTML 看看有没有内嵌自定义 configUrl
  if (looksUiHtml) {
    const htmlRes = await tryFetchText(cleanUrl);
    if (htmlRes.ok) {
      const directHit = await parseSpecOrGroups(htmlRes.text, htmlRes.url);
      if (directHit) return directHit;
      for (const extracted of extractSpecUrlsFromHtml(htmlRes.text, htmlRes.url)) {
        const sub = await tryFetchText(extracted);
        if (sub.ok) {
          const hit = await parseSpecOrGroups(sub.text, sub.url);
          if (hit) return hit;
        }
      }
    }
  }

  // 按上下文前缀逐一探测标准端点
  for (const base of contextBases) {
    for (const probe of standardProbes) {
      const target = `${base}${probe}`;
      if (candidates.includes(target)) continue;
      candidates.push(target);
      const fetched = await tryFetchText(target);
      if (!fetched.ok) continue;
      const hit = await parseSpecOrGroups(fetched.text, fetched.url);
      if (hit) return hit;
    }
  }

  throw new Error(
    '未能从该链接识别到 Swagger / OpenAPI 文档，请确认服务可访问，或直接填入 /v3/api-docs、/v2/api-docs、swagger.json 地址',
  );
}

function extractSwaggerGroups(doc: any, baseRefUrl: string): Array<{ name: string; url: string }> {
  // 1. Springfox / Knife4j /swagger-resources: [{ name, url, location }]
  if (Array.isArray(doc)) {
    const out: Array<{ name: string; url: string }> = [];
    for (const item of doc) {
      const rawU = item?.url || item?.location;
      if (typeof rawU === 'string' && rawU.trim()) {
        out.push({
          name: String(item.name || rawU).trim(),
          url: resolveRelativeUrl(rawU.trim(), baseRefUrl),
        });
      }
    }
    return out;
  }
  // 2. SpringDoc /v3/api-docs/swagger-config: { urls: [{ name, url }], url?: "..." }
  if (Array.isArray(doc?.urls) && doc.urls.length > 0) {
    return doc.urls
      .filter((x: any) => typeof x?.url === 'string' && x.url.trim())
      .map((x: any) => ({
        name: String(x.name || x.url).trim(),
        url: resolveRelativeUrl(x.url.trim(), baseRefUrl),
      }));
  }
  if (typeof doc?.url === 'string' && doc.url.trim() && !doc.paths) {
    return [{ name: '默认分组', url: resolveRelativeUrl(doc.url.trim(), baseRefUrl) }];
  }
  return [];
}

async function loadMultiGroupSwagger(
  groups: Array<{ name: string; url: string }>,
  entryUrl: string,
  tryFetchText: (u: string) => Promise<{ ok: boolean; text: string; url: string }>,
  projectId?: string,
): Promise<FetchedSwaggerResult | null> {
  const loaded: Array<{ groupName: string; res: OpenApiImportResult }> = [];
  for (const g of groups.slice(0, 20)) {
    const fetched = await tryFetchText(g.url);
    if (!fetched.ok) continue;
    try {
      const spec = parseJsonOrYaml(fetched.text);
      if (isOpenApiObject(spec)) {
        loaded.push({
          groupName: g.name,
          res: importOpenApiSpec(spec, { sourceUrl: fetched.url, fallbackName: g.name, projectId }),
        });
      }
    } catch {
      // 跳过单个损坏的分组
    }
  }

  if (loaded.length === 0) return null;
  if (loaded.length === 1) {
    const single = loaded[0]!.res;
    single.collection.swaggerSourceUrl = entryUrl;
    return { ...single, resolvedSpecUrl: groups[0]!.url, groupCount: 1 };
  }

  const first = loaded[0]!.res;
  const hostTitle = hostFromUrl(entryUrl);
  const title = first.title && first.title !== loaded[0]!.groupName ? first.title : hostTitle || first.title;

  const groupFolders: ApiFolderItem[] = loaded.map(({ groupName, res }) =>
    newApiFolder({
      name: groupName,
      description: res.description,
      items: res.collection.items,
    }),
  );

  const mergedCollection = newApiCollection({
    name: title,
    description: first.description,
    projectId,
    swaggerSourceUrl: entryUrl,
    auth: first.collection.auth,
    variables: first.collection.variables,
    items: groupFolders,
  });

  const environment = first.baseUrl
    ? newApiEnvironment({
        name: `${title} · ${inferEnvLabel(first.baseUrl)}`,
        projectId,
        variables: first.collection.variables.map((v) => ({ ...v, id: crypto.randomUUID() })),
      })
    : undefined;

  return {
    title,
    description: first.description,
    baseUrl: first.baseUrl,
    collection: mergedCollection,
    environment,
    resolvedSpecUrl: entryUrl,
    groupCount: loaded.length,
  };
}

function deriveSwaggerContextBases(parsed: URL): string[] {
  const origin = parsed.origin;
  const path = parsed.pathname;
  const stripped = path
    .replace(/\/doc\.html$/i, '')
    .replace(/\/swagger-ui\/index\.html$/i, '')
    .replace(/\/swagger-ui\.html$/i, '')
    .replace(/\/swagger\/index\.html$/i, '')
    .replace(/\/redoc\.html$/i, '')
    .replace(/\/+$/, '');

  const bases: string[] = [];
  if (stripped && stripped !== '/') bases.push(`${origin}${stripped}`);
  if (!bases.includes(origin)) bases.push(origin);
  return bases;
}

function extractSpecUrlsFromHtml(html: string, baseUrl: string): string[] {
  if (!html || html.length > 500_000) return [];
  const out: string[] = [];
  const add = (raw: string) => {
    const clean = raw.trim();
    if (!clean || clean.startsWith('javascript:') || clean.endsWith('.css') || clean.endsWith('.js') || clean.endsWith('.png')) {
      return;
    }
    const full = resolveRelativeUrl(clean, baseUrl);
    if (full && !out.includes(full)) out.push(full);
  };

  for (const m of html.matchAll(/\b(?:configUrl|specUrl|url)\s*:\s*["']([^"']+)["']/g)) {
    add(m[1]!);
  }
  return out.slice(0, 6);
}

function resolveRelativeUrl(rel: string, base: string): string {
  try {
    return new URL(rel, base).toString();
  } catch {
    return rel;
  }
}

export function inferEnvKindFromUrl(url: string): EnvKind {
  const lower = url.toLowerCase();
  if (
    /(localhost|127\.0\.0\.1|192\.168\.|10\.\d+\.\d+\.|172\.(1[6-9]|2\d|3[01])\.|\bdev\b|develop|local)/i.test(
      lower,
    )
  ) {
    return 'dev';
  }
  if (/(\btest\b|\bsit\b|\buat\b|\bqa\b)/i.test(lower)) return 'test';
  if (/(\bstaging\b|\bstage\b|\bpre\b|preview)/i.test(lower)) return 'staging';
  return 'prod';
}

function inferEnvLabel(url: string): string {
  return envTagName(inferEnvKindFromUrl(url), undefined);
}

/**
 * 由已解析的 Swagger/OpenAPI 结果直接构建「新项目 + 环境与链接 + 绑定接口集合 + 环境变量」套件
 */
export function buildProjectBundleFromSwagger(opts: {
  swagger: OpenApiImportResult;
  sourceUrl?: string;
  projectName?: string;
  envKind?: EnvKind;
}): {
  project: Project;
  collection: ApiCollection;
  environment?: ApiEnvironment;
} {
  const { swagger, sourceUrl } = opts;
  const name = (opts.projectName ?? '').trim() || swagger.title || '新建接口项目';
  const primaryUrl = swagger.baseUrl || sourceUrl || '';
  const kind = opts.envKind ?? inferEnvKindFromUrl(primaryUrl);
  const envLabel = envTagName(kind, undefined);

  const links = [];
  if (swagger.baseUrl) {
    links.push(
      newLink({
        name: 'API 服务地址',
        envKind: kind,
        envName: envLabel,
        url: swagger.baseUrl,
        note: swagger.description ? swagger.description.slice(0, 200) : undefined,
      }),
    );
  }
  if (sourceUrl && sourceUrl !== swagger.baseUrl) {
    links.push(
      newLink({
        name: 'Swagger 接口文档',
        envKind: kind,
        envName: envLabel,
        url: sourceUrl,
      }),
    );
  }

  const env = newEnvironment({
    name: envLabel,
    kind,
    links,
  });

  const project = newProject({
    name,
    note: swagger.description ? swagger.description.slice(0, 240) : undefined,
    tags: ['API'],
    environments: links.length > 0 ? [env] : [],
  });

  const collection: ApiCollection = {
    ...structuredClone(swagger.collection),
    name,
    projectId: project.id,
    swaggerSourceUrl: sourceUrl ?? swagger.collection.swaggerSourceUrl,
  };

  const environment = swagger.environment
    ? {
        ...structuredClone(swagger.environment),
        name: `${name} · ${envLabel}`,
        projectId: project.id,
      }
    : swagger.baseUrl
      ? newApiEnvironment({
          name: `${name} · ${envLabel}`,
          projectId: project.id,
          variables: [newApiKv({ key: 'baseUrl', value: swagger.baseUrl, enabled: true })],
        })
      : undefined;

  return { project, collection, environment };
}

// ============================ cURL 导入与导出 ============================

export function parseCurlCommand(raw: string): ApiRequestItem {
  // 拼接续行符（Unix \ 、PowerShell ` 、CMD ^）
  const normalized = raw
    .trim()
    .replace(/(?:\\|`|\^)\r?\n\s*/g, ' ')
    .trim();

  const tokens = tokenizeShell(normalized);
  if (tokens.length === 0 || !/^curl(?:\.exe)?$/i.test(tokens[0]!)) {
    throw new Error('不是有效的 cURL 命令（须以 curl 开头）');
  }

  let explicitMethod = '';
  let url = '';
  const headers: ApiKeyValue[] = [];
  const dataParts: string[] = [];
  const formParts: ApiKeyValue[] = [];
  let basicUser = '';
  let basicPass = '';
  let sendCookies = false;

  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const next = () => tokens[++i] ?? '';

    if (tok === '-X' || tok === '--request') {
      explicitMethod = next().toUpperCase();
    } else if (tok.startsWith('-X') && tok.length > 2) {
      explicitMethod = tok.slice(2).toUpperCase();
    } else if (tok === '--url') {
      url = next();
    } else if (tok === '-H' || tok === '--header') {
      const h = next();
      const colon = h.indexOf(':');
      if (colon > 0) {
        headers.push(
          newApiKv({
            key: h.slice(0, colon).trim(),
            value: h.slice(colon + 1).trim(),
            enabled: true,
          }),
        );
      }
    } else if (
      tok === '-d' ||
      tok === '--data' ||
      tok === '--data-raw' ||
      tok === '--data-binary' ||
      tok === '--data-ascii' ||
      tok === '--data-urlencode'
    ) {
      dataParts.push(next());
    } else if (tok === '-F' || tok === '--form') {
      const f = next();
      const eq = f.indexOf('=');
      if (eq > 0) {
        const k = f.slice(0, eq).trim();
        const v = f.slice(eq + 1).trim();
        const isFile = v.startsWith('@');
        formParts.push(
          newApiKv({
            key: k,
            value: isFile ? v.slice(1) : v,
            enabled: true,
            fieldType: isFile ? 'file' : 'text',
          }),
        );
      }
    } else if (tok === '-u' || tok === '--user') {
      const cred = next();
      const c = cred.indexOf(':');
      basicUser = c >= 0 ? cred.slice(0, c) : cred;
      basicPass = c >= 0 ? cred.slice(c + 1) : '';
    } else if (tok === '-b' || tok === '--cookie') {
      const cookieVal = next();
      headers.push(newApiKv({ key: 'Cookie', value: cookieVal, enabled: true }));
      sendCookies = true;
    } else if (tok === '-A' || tok === '--user-agent') {
      headers.push(newApiKv({ key: 'User-Agent', value: next(), enabled: true }));
    } else if (
      tok === '-L' ||
      tok === '--location' ||
      tok === '-k' ||
      tok === '--insecure' ||
      tok === '-s' ||
      tok === '--silent' ||
      tok === '-S' ||
      tok === '--show-error' ||
      tok === '-i' ||
      tok === '--include' ||
      tok === '-v' ||
      tok === '--verbose' ||
      tok === '--compressed' ||
      tok === '-G' ||
      tok === '--get'
    ) {
      if (tok === '-G' || tok === '--get') explicitMethod = explicitMethod || 'GET';
    } else if (tok === '-I' || tok === '--head') {
      explicitMethod = 'HEAD';
    } else if (tok.startsWith('-')) {
      // 带参数的其它未知长选项保守跳过一个值（仅限明显带参选项）
      if (/^--(output|connect-timeout|max-time|proxy|cacert|cert|key|resolve)$/.test(tok) || tok === '-o' || tok === '-x') {
        i += 1;
      }
    } else if (!url) {
      url = tok;
    }
  }

  let auth: ApiAuth = { type: 'none' };
  const authHdrIdx = headers.findIndex((h) => h.key.toLowerCase() === 'authorization');
  if (basicUser || basicPass) {
    auth = { type: 'basic', username: basicUser, password: basicPass };
  } else if (authHdrIdx >= 0) {
    const val = headers[authHdrIdx]!.value.trim();
    if (/^Bearer\s+(.+)$/i.test(val)) {
      auth = { type: 'bearer', token: val.replace(/^Bearer\s+/i, '').trim() };
      headers.splice(authHdrIdx, 1);
    }
  }

  let body: ApiBody = { mode: 'none' };
  if (formParts.length > 0) {
    body = { mode: 'form-data', formData: formParts };
  } else if (dataParts.length > 0) {
    const combined = dataParts.join('&');
    const ct = headers.find((h) => h.key.toLowerCase() === 'content-type')?.value.toLowerCase() ?? '';
    const trimmedBody = combined.trim();
    if (
      ct.includes('json') ||
      ((trimmedBody.startsWith('{') || trimmedBody.startsWith('[')) && isValidJson(trimmedBody))
    ) {
      body = { mode: 'json', raw: combined, rawLanguage: 'json' };
    } else if (ct.includes('x-www-form-urlencoded')) {
      body = {
        mode: 'urlencoded',
        urlencoded: combined.split('&').map((seg) => {
          const eq = seg.indexOf('=');
          return newApiKv({
            key: eq >= 0 ? decodeURIComponent(seg.slice(0, eq)) : decodeURIComponent(seg),
            value: eq >= 0 ? decodeURIComponent(seg.slice(eq + 1)) : '',
            enabled: true,
          });
        }),
      };
    } else {
      body = { mode: 'raw', raw: combined, rawLanguage: 'text' };
    }
  }

  const inferredMethod =
    explicitMethod ||
    (body.mode !== 'none' ? 'POST' : 'GET');
  const method = normalizeMethod(inferredMethod);
  const { query } = splitUrlAndQuery(url);
  const pathParams = extractPathParamKeys(url).map((k) => newApiKv({ key: k, value: '' }));

  let shortName = url;
  try {
    const u = new URL(url.startsWith('http') ? url : `https://${url}`);
    shortName = u.pathname && u.pathname !== '/' ? u.pathname : u.host;
  } catch {
    // keep raw
  }

  return newApiRequest({
    name: shortName || 'cURL 请求',
    method,
    url,
    queryParams: query,
    pathParams,
    headers,
    auth,
    body,
    sendCookies,
  });
}

function tokenizeShell(cmd: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  let ansiC = false;
  let hasToken = false;

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (!quote && ch === '$' && cmd[i + 1] === "'") {
      quote = "'";
      ansiC = true;
      hasToken = true;
      i += 1;
      continue;
    }
    if (quote === "'") {
      if (ansiC && ch === '\\' && i + 1 < cmd.length) {
        const next = cmd[++i]!;
        cur += next === 'n' ? '\n' : next === 'r' ? '\r' : next === 't' ? '\t' : next;
      } else if (ch === "'") {
        quote = null;
        ansiC = false;
      } else {
        cur += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < cmd.length && /["\\$`]/.test(cmd[i + 1]!)) {
        cur += cmd[++i]!;
      } else if (ch === '"') {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
    } else if (ch === '\\' && i + 1 < cmd.length) {
      cur += cmd[++i]!;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken || cur.length > 0) {
        out.push(cur);
        cur = '';
        hasToken = false;
      }
    } else {
      cur += ch;
      hasToken = true;
    }
  }
  if (hasToken || cur.length > 0) out.push(cur);
  return out;
}

function shellSingleQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** 将请求导出为可直接粘贴终端执行的 cURL 命令 */
export function toCurlCommand(
  request: ApiRequestItem,
  vars: VariableMap = {},
  folderPath: ApiFolderItem[] = [],
  collection?: ApiCollection | null,
): string {
  const effectiveAuth = resolveEffectiveAuth(request, folderPath, collection);
  let targetUrl = request.url.trim();
  try {
    targetUrl = buildFinalUrl(request, vars, effectiveAuth);
  } catch {
    targetUrl = interpolateVariables(request.url.trim(), vars);
  }

  const lines: string[] = [`curl -X ${request.method} ${shellSingleQuote(targetUrl)}`];
  const headerList: Array<[string, string]> = [];
  const hasHdr = (name: string) =>
    headerList.some(([k]) => k.toLowerCase() === name.toLowerCase());
  const setHdr = (name: string, val: string) => {
    const idx = headerList.findIndex(([k]) => k.toLowerCase() === name.toLowerCase());
    if (idx >= 0) headerList[idx] = [name, val];
    else headerList.push([name, val]);
  };
  const delHdr = (name: string) => {
    const idx = headerList.findIndex(([k]) => k.toLowerCase() === name.toLowerCase());
    if (idx >= 0) headerList.splice(idx, 1);
  };

  for (const row of request.headers) {
    const k = interpolateVariables(row.key.trim(), vars);
    if (row.enabled && k) setHdr(k, interpolateVariables(row.value, vars));
  }
  if (effectiveAuth.type === 'bearer' && effectiveAuth.token.trim() && !hasHdr('Authorization')) {
    const tok = interpolateVariables(effectiveAuth.token.trim(), vars);
    setHdr('Authorization', /^Bearer\s+/i.test(tok) ? tok : `Bearer ${tok}`);
  } else if (
    effectiveAuth.type === 'basic' &&
    (effectiveAuth.username || effectiveAuth.password) &&
    !hasHdr('Authorization')
  ) {
    const rawCred = `${interpolateVariables(effectiveAuth.username, vars)}:${interpolateVariables(effectiveAuth.password, vars)}`;
    const bytes = new TextEncoder().encode(rawCred);
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    setHdr('Authorization', `Basic ${btoa(bin)}`);
  } else if (
    effectiveAuth.type === 'apikey' &&
    effectiveAuth.in === 'header' &&
    effectiveAuth.key.trim() &&
    !hasHdr(effectiveAuth.key.trim())
  ) {
    setHdr(
      interpolateVariables(effectiveAuth.key.trim(), vars),
      interpolateVariables(effectiveAuth.value, vars),
    );
  }
  if (request.customUserAgent?.trim()) {
    setHdr('User-Agent', interpolateVariables(request.customUserAgent.trim(), vars));
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    if (request.body.mode === 'json' && !hasHdr('Content-Type')) {
      setHdr('Content-Type', 'application/json');
    } else if (request.body.mode === 'urlencoded' && !hasHdr('Content-Type')) {
      setHdr('Content-Type', 'application/x-www-form-urlencoded');
    } else if (request.body.mode === 'form-data') {
      delHdr('Content-Type');
    }
  }

  for (const [k, v] of headerList) {
    lines.push(`  -H ${shellSingleQuote(`${k}: ${v}`)}`);
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const { body } = request;
    if ((body.mode === 'json' || body.mode === 'raw') && body.raw?.trim()) {
      lines.push(`  --data-raw ${shellSingleQuote(interpolateVariables(body.raw, vars))}`);
    } else if (body.mode === 'urlencoded') {
      const params = new URLSearchParams();
      for (const r of body.urlencoded ?? []) {
        const k = interpolateVariables(r.key.trim(), vars);
        if (r.enabled && k) params.append(k, interpolateVariables(r.value, vars));
      }
      const str = params.toString();
      if (str) lines.push(`  --data-raw ${shellSingleQuote(str)}`);
    } else if (body.mode === 'form-data') {
      for (const r of body.formData ?? []) {
        const k = interpolateVariables(r.key.trim(), vars);
        if (!r.enabled || !k) continue;
        const val = r.fieldType === 'file' ? `@${r.value || 'file'}` : interpolateVariables(r.value, vars);
        lines.push(`  -F ${shellSingleQuote(`${k}=${val}`)}`);
      }
    }
  }

  return lines.join(' \\\n');
}

// ============================ 辅助工具 ============================

function normalizeMethod(raw: unknown): HttpMethod {
  const upper = String(raw ?? 'GET').trim().toUpperCase() as HttpMethod;
  return HTTP_METHODS.includes(upper) ? upper : 'GET';
}

function isValidJson(s: string): boolean {
  try {
    JSON.parse(s);
    return true;
  } catch {
    return false;
  }
}

function safeOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

function safeProtocol(url: string): string {
  try {
    return new URL(url).protocol.replace(':', '');
  } catch {
    return '';
  }
}

function hostFromUrl(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

function trimTrailingSlash(url: string): string {
  return url.length > 1 && url.endsWith('/') ? url.replace(/\/+$/, '') : url;
}
