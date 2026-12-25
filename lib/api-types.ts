// ---------------------------------------------------------------------------
// 类 Postman 接口调试工作台数据模型
// 集合（ApiCollection）与环境变量（ApiEnvironment）随工作区加密存储与多端同步；
// 请求历史与临时标签页状态仅存本机 storage.local，不膨胀同步密文体积。
// ---------------------------------------------------------------------------

export type HttpMethod =
  | 'GET'
  | 'POST'
  | 'PUT'
  | 'PATCH'
  | 'DELETE'
  | 'HEAD'
  | 'OPTIONS';

export const HTTP_METHODS: HttpMethod[] = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
];

export const METHOD_BADGE_CLASS: Record<HttpMethod, string> = {
  GET: 'bg-emerald-50 text-emerald-700 border-emerald-200/80',
  POST: 'bg-amber-50 text-amber-700 border-amber-200/80',
  PUT: 'bg-sky-50 text-sky-700 border-sky-200/80',
  PATCH: 'bg-violet-50 text-violet-700 border-violet-200/80',
  DELETE: 'bg-rose-50 text-rose-700 border-rose-200/80',
  HEAD: 'bg-teal-50 text-teal-700 border-teal-200/80',
  OPTIONS: 'bg-gray-100 text-gray-600 border-gray-200/80',
};

export const METHOD_TEXT_CLASS: Record<HttpMethod, string> = {
  GET: 'text-emerald-600',
  POST: 'text-amber-600',
  PUT: 'text-sky-600',
  PATCH: 'text-violet-600',
  DELETE: 'text-rose-600',
  HEAD: 'text-teal-600',
  OPTIONS: 'text-gray-500',
};

export interface ApiKeyValue {
  id: string;
  key: string;
  value: string;
  description?: string;
  enabled: boolean;
  /** form-data 专用：文本字段或文件字段 */
  fieldType?: 'text' | 'file';
}

export type ApiAuth =
  | { type: 'inherit' }
  | { type: 'none' }
  | { type: 'bearer'; token: string }
  | { type: 'basic'; username: string; password: string }
  | { type: 'apikey'; key: string; value: string; in: 'header' | 'query' };

export type ApiBodyMode = 'none' | 'json' | 'form-data' | 'urlencoded' | 'raw';
export type ApiRawLanguage = 'json' | 'text' | 'xml' | 'html' | 'javascript';

export interface ApiBody {
  mode: ApiBodyMode;
  raw?: string;
  rawLanguage?: ApiRawLanguage;
  urlencoded?: ApiKeyValue[];
  formData?: ApiKeyValue[];
}

/** 响应后自动提取字段写入环境/集合变量（如登录接口 data.token -> token） */
export interface ApiVarExtraction {
  id: string;
  source: 'body' | 'header';
  /** body 时为点分/下标路径（如 data.token, result.list[0].id）；header 时为响应头名 */
  path: string;
  variable: string;
  target: 'env' | 'collection';
  enabled: boolean;
}

export interface ApiRequestItem {
  id: string;
  kind: 'request';
  name: string;
  description?: string;
  method: HttpMethod;
  url: string;
  queryParams: ApiKeyValue[];
  pathParams: ApiKeyValue[];
  headers: ApiKeyValue[];
  auth: ApiAuth;
  body: ApiBody;
  extractions?: ApiVarExtraction[];
  sendCookies?: boolean;
  customUserAgent?: string;
  updatedAt: number;
}

export interface ApiFolderItem {
  id: string;
  kind: 'folder';
  name: string;
  description?: string;
  auth?: ApiAuth;
  items: ApiTreeNode[];
  updatedAt: number;
}

export type ApiTreeNode = ApiFolderItem | ApiRequestItem;

export interface ApiCollection {
  id: string;
  name: string;
  description?: string;
  /** 关联的项目 ID（可选）：关联后可直接复用该项目的环境地址，并在项目详情页直达 */
  projectId?: string;
  /** 导入来源的 Swagger/OpenAPI URL（可选）：保留后支持一键重新拉取增量同步接口 */
  swaggerSourceUrl?: string;
  /** 集合级认证（子文件夹与请求选 inherit 时自动继承） */
  auth?: ApiAuth;
  /** 集合级变量（如 baseUrl, token） */
  variables: ApiKeyValue[];
  items: ApiTreeNode[];
  createdAt: number;
  updatedAt: number;
}

export interface ApiEnvironment {
  id: string;
  name: string;
  /** 可选关联项目：切换项目时优先推荐对应环境 */
  projectId?: string;
  variables: ApiKeyValue[];
  updatedAt: number;
}

export interface ApiResponseSnapshot {
  status: number;
  statusText: string;
  ok: boolean;
  timeMs: number;
  sizeBytes: number;
  contentType: string;
  finalUrl: string;
  text: string;
  /** 图片等二进制响应预览用的 dataURL / objectURL */
  imageDataUrl?: string;
  headers: Array<[string, string]>;
  extractedVars?: Array<{ variable: string; value: string; target: 'env' | 'collection' }>;
}

export interface ApiHistoryEntry {
  id: string;
  timestamp: number;
  method: HttpMethod;
  url: string;
  name: string;
  status?: number;
  timeMs?: number;
  sizeBytes?: number;
  request: ApiRequestItem;
}

// ---------------- 工厂与树操作工具 ----------------

export function apiUid(): string {
  return crypto.randomUUID();
}

export function newApiKv(partial: Partial<ApiKeyValue> = {}): ApiKeyValue {
  return {
    id: partial.id || apiUid(),
    key: partial.key ?? '',
    value: partial.value ?? '',
    description: partial.description,
    enabled: partial.enabled ?? true,
    fieldType: partial.fieldType,
  };
}

export function newApiRequest(partial: Partial<ApiRequestItem> = {}): ApiRequestItem {
  const ts = partial.updatedAt ?? Date.now();
  return {
    id: partial.id || apiUid(),
    kind: 'request',
    name: partial.name?.trim() || '新建请求',
    description: partial.description,
    method: partial.method ?? 'GET',
    url: partial.url ?? '',
    queryParams: partial.queryParams ? partial.queryParams.map(newApiKv) : [],
    pathParams: partial.pathParams ? partial.pathParams.map(newApiKv) : [],
    headers: partial.headers ? partial.headers.map(newApiKv) : [],
    auth: partial.auth ?? { type: 'inherit' },
    body: partial.body ?? { mode: 'none' },
    extractions: partial.extractions,
    sendCookies: partial.sendCookies,
    customUserAgent: partial.customUserAgent,
    updatedAt: ts,
  };
}

export function newApiFolder(partial: Partial<ApiFolderItem> = {}): ApiFolderItem {
  return {
    id: partial.id || apiUid(),
    kind: 'folder',
    name: partial.name?.trim() || '新建目录',
    description: partial.description,
    auth: partial.auth,
    items: partial.items ?? [],
    updatedAt: partial.updatedAt ?? Date.now(),
  };
}

export function newApiCollection(partial: Partial<ApiCollection> = {}): ApiCollection {
  const ts = partial.updatedAt ?? Date.now();
  return {
    id: partial.id || apiUid(),
    name: partial.name?.trim() || '未命名集合',
    description: partial.description,
    projectId: partial.projectId,
    swaggerSourceUrl: partial.swaggerSourceUrl,
    auth: partial.auth ?? { type: 'none' },
    variables: partial.variables ? partial.variables.map(newApiKv) : [],
    items: partial.items ?? [],
    createdAt: partial.createdAt ?? ts,
    updatedAt: ts,
  };
}

export function newApiEnvironment(partial: Partial<ApiEnvironment> = {}): ApiEnvironment {
  return {
    id: partial.id || apiUid(),
    name: partial.name?.trim() || '默认环境',
    projectId: partial.projectId,
    variables: partial.variables ? partial.variables.map(newApiKv) : [],
    updatedAt: partial.updatedAt ?? Date.now(),
  };
}

/** 统计树中所有请求总数 */
export function countCollectionRequests(nodes: ApiTreeNode[]): number {
  let count = 0;
  for (const node of nodes) {
    if (node.kind === 'request') count += 1;
    else count += countCollectionRequests(node.items);
  }
  return count;
}

/** 展平集合内所有请求及其祖先链路（用于认证继承、搜索、导出等） */
export interface FlatApiRequest {
  collectionId: string;
  folderPath: ApiFolderItem[];
  request: ApiRequestItem;
}

export function flattenCollectionRequests(
  collection: ApiCollection,
  nodes: ApiTreeNode[] = collection.items,
  ancestors: ApiFolderItem[] = [],
): FlatApiRequest[] {
  const out: FlatApiRequest[] = [];
  for (const node of nodes) {
    if (node.kind === 'request') {
      out.push({ collectionId: collection.id, folderPath: ancestors, request: node });
    } else {
      out.push(...flattenCollectionRequests(collection, node.items, [...ancestors, node]));
    }
  }
  return out;
}

/** 在集合树中按 id 查找请求及其祖先文件夹 */
export function findRequestInCollections(
  collections: ApiCollection[],
  requestId: string,
): { collection: ApiCollection; folderPath: ApiFolderItem[]; request: ApiRequestItem } | null {
  for (const col of collections) {
    const hit = flattenCollectionRequests(col).find((x) => x.request.id === requestId);
    if (hit) return { collection: col, folderPath: hit.folderPath, request: hit.request };
  }
  return null;
}

/** 深拷贝树节点并全部重新生成新 ID（用于复制集合/目录/请求或合并导入） */
export function cloneApiTreeNode(node: ApiTreeNode): ApiTreeNode {
  const ts = Date.now();
  if (node.kind === 'request') {
    const cloned = structuredClone(node);
    cloned.id = apiUid();
    cloned.queryParams = cloned.queryParams.map((kv) => ({ ...kv, id: apiUid() }));
    cloned.pathParams = cloned.pathParams.map((kv) => ({ ...kv, id: apiUid() }));
    cloned.headers = cloned.headers.map((kv) => ({ ...kv, id: apiUid() }));
    if (cloned.body.urlencoded) {
      cloned.body.urlencoded = cloned.body.urlencoded.map((kv) => ({ ...kv, id: apiUid() }));
    }
    if (cloned.body.formData) {
      cloned.body.formData = cloned.body.formData.map((kv) => ({ ...kv, id: apiUid() }));
    }
    if (cloned.extractions) {
      cloned.extractions = cloned.extractions.map((ex) => ({ ...ex, id: apiUid() }));
    }
    cloned.updatedAt = ts;
    return cloned;
  }
  return {
    ...structuredClone(node),
    id: apiUid(),
    updatedAt: ts,
    items: node.items.map(cloneApiTreeNode),
  };
}
