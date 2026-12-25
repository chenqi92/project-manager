// ---------------------------------------------------------------------------
// 接口请求构建、{{变量}} 插值、认证继承、实际发送与响应后置变量提取
// ---------------------------------------------------------------------------
import { hasHost, requestHost } from './feeds';
import {
  newApiKv,
  type ApiAuth,
  type ApiCollection,
  type ApiEnvironment,
  type ApiFolderItem,
  type ApiKeyValue,
  type ApiRequestItem,
  type ApiResponseSnapshot,
  type ApiVarExtraction,
} from './api-types';

export type VariableMap = Record<string, string>;

/** 构建变量优先级映射：全局变量 -> 集合变量 -> 项目关联环境 baseUrl -> 当前激活环境变量 */
export function buildVariableMap(opts: {
  globals?: ApiKeyValue[];
  collection?: ApiCollection | null;
  environment?: ApiEnvironment | null;
  extra?: Record<string, string>;
}): VariableMap {
  const map: VariableMap = {};
  const applyList = (list?: ApiKeyValue[]) => {
    for (const item of list ?? []) {
      const k = item.key.trim();
      if (item.enabled && k) map[k] = item.value;
    }
  };
  applyList(opts.globals);
  applyList(opts.collection?.variables);
  if (opts.extra) {
    for (const [k, v] of Object.entries(opts.extra)) {
      if (k.trim()) map[k.trim()] = v;
    }
  }
  applyList(opts.environment?.variables);
  return map;
}

function resolveDynamicVar(name: string): string | undefined {
  switch (name) {
    case '$timestamp':
      return String(Math.floor(Date.now() / 1000));
    case '$isoTimestamp':
      return new Date().toISOString();
    case '$guid':
    case '$randomUUID':
      return crypto.randomUUID();
    case '$randomInt':
      return String(Math.floor(Math.random() * 1000));
    default:
      return undefined;
  }
}

/** 替换字符串中的 {{variable}}（支持嵌套变量引用，最多 4 层防环） */
export function interpolateVariables(input: string, vars: VariableMap): string {
  if (!input || !input.includes('{{')) return input;
  let current = input;
  for (let depth = 0; depth < 4; depth++) {
    let changed = false;
    current = current.replace(/\{\{\s*([$\w.-]+)\s*\}\}/g, (full, rawName: string) => {
      const dyn = resolveDynamicVar(rawName);
      if (dyn !== undefined) {
        changed = true;
        return dyn;
      }
      if (Object.prototype.hasOwnProperty.call(vars, rawName)) {
        changed = true;
        return vars[rawName]!;
      }
      return full;
    });
    if (!changed || !current.includes('{{')) break;
  }
  return current;
}

/**
 * 提取 URL 路径中的路径参数名：
 * - 支持 OpenAPI / Swagger 风格：/users/{id}/orders/{orderId}（自动跳过双花括号 {{baseUrl}}）
 * - 支持 Postman / Express 风格：/users/:id（自动跳过协议 http:// 与端口号 :8080）
 */
export function extractPathParamKeys(rawUrl: string): string[] {
  if (!rawUrl) return [];
  // 先剥离 {{...}} 环境变量与 ?query #hash
  const withoutEnv = rawUrl.replace(/\{\{[^{}]*\}\}/g, '__ENV__');
  const pathOnly = withoutEnv.split(/[?#]/)[0] ?? '';
  // 去掉 scheme://host:port 前缀，避免把 :8080 当成 :param
  const afterAuthority = pathOnly.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]*/, '');
  const target = afterAuthority || pathOnly;

  const keys: string[] = [];
  const push = (k: string) => {
    if (k && !keys.includes(k)) keys.push(k);
  };

  for (const m of target.matchAll(/\{([A-Za-z_][A-Za-z0-9_.-]*)\}/g)) {
    push(m[1]!);
  }
  for (const m of target.matchAll(/(?:^|\/):([A-Za-z_][A-Za-z0-9_.-]*)/g)) {
    push(m[1]!);
  }
  return keys;
}

/** 根据最新 URL 同步 pathParams 列表（保留已有键值与描述） */
export function syncPathParamsWithUrl(url: string, existing: ApiKeyValue[]): ApiKeyValue[] {
  const keys = extractPathParamKeys(url);
  if (keys.length === 0) return [];
  const byKey = new Map(existing.map((p) => [p.key, p]));
  return keys.map((key) => {
    const prev = byKey.get(key);
    return prev ? { ...prev, enabled: true } : newApiKv({ key, value: '', enabled: true });
  });
}

/** 从 URL 字符串解析出基础地址（不含 ?query）与 Query 参数行 */
export function splitUrlAndQuery(rawUrl: string): { base: string; query: ApiKeyValue[] } {
  const hashIdx = rawUrl.indexOf('#');
  const hash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : '';
  const beforeHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
  const qIdx = beforeHash.indexOf('?');
  if (qIdx < 0) return { base: rawUrl, query: [] };

  const base = beforeHash.slice(0, qIdx) + hash;
  const queryStr = beforeHash.slice(qIdx + 1);
  if (!queryStr) return { base, query: [] };

  const out: ApiKeyValue[] = [];
  for (const seg of queryStr.split('&')) {
    if (!seg) continue;
    const eq = seg.indexOf('=');
    const rawK = eq >= 0 ? seg.slice(0, eq) : seg;
    const rawV = eq >= 0 ? seg.slice(eq + 1) : '';
    out.push(
      newApiKv({
        key: safeDecodeQueryPart(rawK),
        value: safeDecodeQueryPart(rawV),
        enabled: true,
      }),
    );
  }
  return { base, query: out };
}

function safeDecodeQueryPart(s: string): string {
  // 保留 {{var}} 不破坏
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

function encodeQueryPartPreservingVars(s: string): string {
  // 对 {{var}} 占位符原样保留，其余字符做 encodeURIComponent
  return s
    .split(/(\{\{[^{}]+\}\})/g)
    .map((part) => (/^\{\{[^{}]+\}\}$/.test(part) ? part : encodeURIComponent(part)))
    .join('');
}

/** 把启用中的 Query 参数合并回展示 URL */
export function composeUrlWithQuery(rawUrl: string, queryParams: ApiKeyValue[]): string {
  const hashIdx = rawUrl.indexOf('#');
  const hash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : '';
  const beforeHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
  const qIdx = beforeHash.indexOf('?');
  const base = qIdx >= 0 ? beforeHash.slice(0, qIdx) : beforeHash;

  const active = queryParams.filter((p) => p.enabled && p.key.trim());
  if (active.length === 0) return base + hash;
  const qs = active
    .map((p) => `${encodeQueryPartPreservingVars(p.key.trim())}=${encodeQueryPartPreservingVars(p.value)}`)
    .join('&');
  return `${base}?${qs}${hash}`;
}

/** 沿着 请求 -> 父文件夹链(近到远) -> 集合 解析最终生效的认证配置 */
export function resolveEffectiveAuth(
  request: ApiRequestItem,
  folderPath: ApiFolderItem[] = [],
  collection?: ApiCollection | null,
): ApiAuth {
  if (request.auth.type !== 'inherit') return request.auth;
  for (let i = folderPath.length - 1; i >= 0; i--) {
    const fAuth = folderPath[i]?.auth;
    if (fAuth && fAuth.type !== 'inherit') return fAuth;
  }
  if (collection?.auth && collection.auth.type !== 'inherit') return collection.auth;
  return { type: 'none' };
}

/** 构建最终可请求的完整 URL（完成环境变量替换、路径参数替换、Query 参数与 Query API-Key 拼接） */
export function buildFinalUrl(
  request: ApiRequestItem,
  vars: VariableMap,
  effectiveAuth: ApiAuth,
): string {
  let raw = interpolateVariables(request.url.trim(), vars);
  if (!raw) throw new Error('请输入请求 URL');

  // 替换路径变量 {id} 与 :id
  const pathMap = new Map<string, string>();
  for (const p of request.pathParams) {
    if (p.enabled && p.key.trim() && p.value !== '') {
      pathMap.set(p.key.trim(), interpolateVariables(p.value, vars));
    }
  }
  if (pathMap.size > 0) {
    raw = raw.replace(/\{([A-Za-z_][A-Za-z0-9_.-]*)\}/g, (full, k: string) =>
      pathMap.has(k) ? encodeURIComponent(pathMap.get(k)!) : full,
    );
    raw = raw.replace(/(\/):([A-Za-z_][A-Za-z0-9_.-]*)/g, (full, slash: string, k: string) =>
      pathMap.has(k) ? `${slash}${encodeURIComponent(pathMap.get(k)!)}` : full,
    );
  }

  // 若省去协议（如 localhost:8080/api 或 api.example.com/v1），智能补全协议
  if (!/^https?:\/\//i.test(raw)) {
    if (/\{\{[^{}]+\}\}/.test(raw)) {
      const unresolved = raw.match(/\{\{[^{}]+\}\}/)?.[0] ?? '{{variable}}';
      throw new Error(`变量 ${unresolved} 未定义，请在右上角选择或配置环境变量`);
    }
    const isLocal = /^(localhost|127\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|\[::1\])(?::\d+)?(?:\/|$)/i.test(
      raw,
    );
    raw = `${isLocal ? 'http' : 'https'}://${raw}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`请求 URL 格式不合法：${raw}`);
  }

  // 若 queryParams 表格有条目，以表格的启用项为准覆盖 URL 上的 search（保持与编辑器一致）
  if (request.queryParams.length > 0) {
    parsed.search = '';
    for (const q of request.queryParams) {
      const k = interpolateVariables(q.key.trim(), vars);
      if (q.enabled && k) {
        parsed.searchParams.append(k, interpolateVariables(q.value, vars));
      }
    }
  }

  if (effectiveAuth.type === 'apikey' && effectiveAuth.in === 'query' && effectiveAuth.key.trim()) {
    parsed.searchParams.set(
      interpolateVariables(effectiveAuth.key.trim(), vars),
      interpolateVariables(effectiveAuth.value, vars),
    );
  }

  return parsed.toString();
}

function encodeBasicAuth(user: string, pass: string): string {
  const bytes = new TextEncoder().encode(`${user}:${pass}`);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return `Basic ${btoa(bin)}`;
}

/** 构建请求头（含 Auth 注入与默认 Content-Type 推断） */
export function buildRequestHeaders(
  request: ApiRequestItem,
  vars: VariableMap,
  effectiveAuth: ApiAuth,
): Headers {
  const headers = new Headers();
  for (const row of request.headers) {
    const k = interpolateVariables(row.key.trim(), vars);
    if (row.enabled && k) {
      headers.set(k, interpolateVariables(row.value, vars));
    }
  }

  if (effectiveAuth.type === 'bearer' && effectiveAuth.token.trim()) {
    if (!headers.has('Authorization')) {
      const tok = interpolateVariables(effectiveAuth.token.trim(), vars);
      headers.set('Authorization', /^Bearer\s+/i.test(tok) ? tok : `Bearer ${tok}`);
    }
  } else if (effectiveAuth.type === 'basic' && (effectiveAuth.username || effectiveAuth.password)) {
    if (!headers.has('Authorization')) {
      headers.set(
        'Authorization',
        encodeBasicAuth(
          interpolateVariables(effectiveAuth.username, vars),
          interpolateVariables(effectiveAuth.password, vars),
        ),
      );
    }
  } else if (
    effectiveAuth.type === 'apikey' &&
    effectiveAuth.in === 'header' &&
    effectiveAuth.key.trim()
  ) {
    const k = interpolateVariables(effectiveAuth.key.trim(), vars);
    if (!headers.has(k)) {
      headers.set(k, interpolateVariables(effectiveAuth.value, vars));
    }
  }

  if (request.customUserAgent?.trim()) {
    headers.set('User-Agent', interpolateVariables(request.customUserAgent.trim(), vars));
  }

  return headers;
}

/** 按点分与数组下标路径从 JSON 对象提取标量或对象（如 data.token, list[0].id, ['x-key']） */
export function extractJsonByPath(root: unknown, rawPath: string): unknown {
  const path = rawPath.trim().replace(/^\$\.?/, '');
  if (!path) return root;

  const segments: string[] = [];
  const tokenRe = /([^.[\]]+)|\[(\d+|'[^']*'|"[^"]*")\]/g;
  for (const m of path.matchAll(tokenRe)) {
    if (m[1] !== undefined) segments.push(m[1]);
    else if (m[2] !== undefined) segments.push(m[2].replace(/^['"]|['"]$/g, ''));
  }

  let cur: unknown = root;
  for (const seg of segments) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else if (typeof cur === 'object') {
      cur = (cur as Record<string, unknown>)[seg];
    } else {
      return undefined;
    }
  }
  return cur;
}

export function runResponseExtractions(
  extractions: ApiVarExtraction[] | undefined,
  responseText: string,
  responseHeaders: Array<[string, string]>,
): Array<{ variable: string; value: string; target: 'env' | 'collection' }> {
  const active = (extractions ?? []).filter(
    (e) => e.enabled && e.variable.trim() && e.path.trim(),
  );
  if (active.length === 0) return [];

  let parsedBody: unknown = undefined;
  let bodyParsed = false;

  const results: Array<{ variable: string; value: string; target: 'env' | 'collection' }> = [];
  for (const rule of active) {
    if (rule.source === 'header') {
      const wanted = rule.path.trim().toLowerCase();
      const hit = responseHeaders.find(([k]) => k.toLowerCase() === wanted);
      if (hit) {
        results.push({ variable: rule.variable.trim(), value: hit[1], target: rule.target });
      }
      continue;
    }

    if (!bodyParsed) {
      bodyParsed = true;
      try {
        parsedBody = JSON.parse(responseText);
      } catch {
        parsedBody = undefined;
      }
    }
    if (parsedBody === undefined) continue;
    const val = extractJsonByPath(parsedBody, rule.path);
    if (val !== undefined && val !== null) {
      results.push({
        variable: rule.variable.trim(),
        value: typeof val === 'object' ? JSON.stringify(val) : String(val),
        target: rule.target,
      });
    }
  }
  return results;
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** 执行一次真实 HTTP 请求 */
export async function executeApiRequest(opts: {
  request: ApiRequestItem;
  vars: VariableMap;
  effectiveAuth: ApiAuth;
  /** form-data 文件字段在内存里的 File 实例映射（rowId -> File） */
  files?: Record<string, File | undefined>;
  signal?: AbortSignal;
  skipPermissionCheck?: boolean;
}): Promise<ApiResponseSnapshot> {
  const { request, vars, effectiveAuth, files, signal } = opts;
  const finalUrl = buildFinalUrl(request, vars, effectiveAuth);

  if (!opts.skipPermissionCheck) {
    const granted = (await hasHost(finalUrl)) || (await requestHost(finalUrl));
    if (!granted) {
      throw new Error(`未获得目标域名访问权限：${new URL(finalUrl).origin}`);
    }
  }

  const headers = buildRequestHeaders(request, vars, effectiveAuth);
  const init: RequestInit = {
    method: request.method,
    headers,
    credentials: request.sendCookies ? 'include' : 'omit',
    signal: signal ?? AbortSignal.timeout(30_000),
  };

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const { body } = request;
    if (body.mode === 'json') {
      const raw = interpolateVariables(body.raw ?? '', vars);
      if (raw.trim()) {
        init.body = raw;
        if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
      }
    } else if (body.mode === 'raw') {
      const raw = interpolateVariables(body.raw ?? '', vars);
      if (raw.length > 0) {
        init.body = raw;
        if (!headers.has('Content-Type')) {
          const langMime: Record<string, string> = {
            json: 'application/json',
            xml: 'application/xml',
            html: 'text/html',
            javascript: 'application/javascript',
            text: 'text/plain',
          };
          headers.set('Content-Type', langMime[body.rawLanguage ?? 'text'] ?? 'text/plain');
        }
      }
    } else if (body.mode === 'urlencoded') {
      const params = new URLSearchParams();
      for (const row of body.urlencoded ?? []) {
        const k = interpolateVariables(row.key.trim(), vars);
        if (row.enabled && k) params.append(k, interpolateVariables(row.value, vars));
      }
      init.body = params.toString();
      if (!headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/x-www-form-urlencoded;charset=UTF-8');
      }
    } else if (body.mode === 'form-data') {
      const fd = new FormData();
      for (const row of body.formData ?? []) {
        const k = interpolateVariables(row.key.trim(), vars);
        if (!row.enabled || !k) continue;
        if (row.fieldType === 'file') {
          const f = files?.[row.id];
          if (f) fd.append(k, f, f.name);
        } else {
          fd.append(k, interpolateVariables(row.value, vars));
        }
      }
      // FormData 必须让浏览器自动设置带 boundary 的 Content-Type
      headers.delete('Content-Type');
      init.body = fd;
    }
  }

  const t0 = performance.now();
  const res = await fetch(finalUrl, init);
  const timeMs = Math.max(1, Math.round(performance.now() - t0));
  const respHeaders = [...res.headers.entries()];
  const contentType = (res.headers.get('content-type') ?? '').toLowerCase();

  let text = '';
  let sizeBytes = 0;
  let imageDataUrl: string | undefined;

  if (contentType.startsWith('image/')) {
    const buf = await res.arrayBuffer();
    sizeBytes = buf.byteLength;
    const mime = contentType.split(';')[0]!.trim();
    if (mime.includes('svg')) {
      text = new TextDecoder().decode(buf);
    }
    imageDataUrl = `data:${mime};base64,${arrayBufferToBase64(buf)}`;
  } else {
    const buf = await res.arrayBuffer();
    sizeBytes = buf.byteLength;
    text = new TextDecoder().decode(buf);
  }

  const extractedVars = runResponseExtractions(request.extractions, text, respHeaders);

  return {
    status: res.status,
    statusText: res.statusText,
    ok: res.ok,
    timeMs,
    sizeBytes,
    contentType,
    finalUrl: res.url || finalUrl,
    text,
    imageDataUrl,
    headers: respHeaders,
    extractedVars: extractedVars.length > 0 ? extractedVars : undefined,
  };
}
