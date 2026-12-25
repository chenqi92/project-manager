import { useRef, useState } from 'react';
import { Download, FileUp, FolderPlus, Globe, Link2, Plus, RefreshCw, Trash2, Upload } from 'lucide-react';
import { Banner, Button, Input, Modal, Select, Segmented, cx } from '@/components/ui';
import {
  buildProjectBundleFromSwagger,
  fetchSwaggerFromUrl,
  inferEnvKindFromUrl,
  parseAnyApiImport,
  type FetchedSwaggerResult,
  type OpenApiImportResult,
} from '@/lib/api-interop';
import {
  countCollectionRequests,
  type ApiCollection,
  type ApiEnvironment,
  type ApiRequestItem,
} from '@/lib/api-types';
import { ENV_KIND_COLORS, ENV_KIND_LABELS } from '@/lib/vault-ops';
import type { EnvKind, Project } from '@/lib/types';

export type ImportSourceMode = 'url' | 'file' | 'paste';
export type ImportTargetMode = 'new-project' | 'existing-project' | 'standalone';

export interface ApiImportCommitPayload {
  newProject?: Project;
  collection?: ApiCollection;
  environment?: ApiEnvironment;
  curlRequest?: ApiRequestItem;
  replaceCollectionId?: string;
}

export function ApiImportModal({
  projects,
  collections,
  defaultSource = 'url',
  defaultTarget = 'new-project',
  defaultProjectId,
  initialSwaggerUrl = '',
  networkEnabled,
  onEnableNetwork,
  onClose,
  onCommit,
}: {
  projects: Project[];
  collections: ApiCollection[];
  defaultSource?: ImportSourceMode;
  defaultTarget?: ImportTargetMode;
  defaultProjectId?: string;
  initialSwaggerUrl?: string;
  networkEnabled: boolean;
  onEnableNetwork: () => void;
  onClose: () => void;
  onCommit: (payload: ApiImportCommitPayload) => Promise<void> | void;
}) {
  const [source, setSource] = useState<ImportSourceMode>(defaultSource);
  const [target, setTarget] = useState<ImportTargetMode>(
    defaultTarget === 'existing-project' && projects.length === 0 ? 'new-project' : defaultTarget,
  );
  const [swaggerUrl, setSwaggerUrl] = useState(initialSwaggerUrl);
  const [showAuthHdr, setShowAuthHdr] = useState(false);
  const [hdrKey, setHdrKey] = useState('Authorization');
  const [hdrVal, setHdrVal] = useState('');

  const [projectName, setProjectName] = useState('');
  const [envKind, setEnvKind] = useState<EnvKind>(() =>
    initialSwaggerUrl ? inferEnvKindFromUrl(initialSwaggerUrl) : 'dev',
  );
  const [selectedProjectId, setSelectedProjectId] = useState(
    defaultProjectId && projects.some((p) => p.id === defaultProjectId)
      ? defaultProjectId
      : projects[0]?.id ?? '',
  );
  const [replaceExisting, setReplaceExisting] = useState(true);

  const [file, setFile] = useState<File | null>(null);
  const [pasteText, setPasteText] = useState('');
  const [probed, setProbed] = useState<FetchedSwaggerResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  const customHeaders = (): Record<string, string> | undefined => {
    if (!showAuthHdr || !hdrKey.trim() || !hdrVal.trim()) return undefined;
    return { [hdrKey.trim()]: hdrVal.trim() };
  };

  const probeUrl = async (): Promise<FetchedSwaggerResult | null> => {
    setErr('');
    if (!networkEnabled) {
      onEnableNetwork();
    }
    setBusy(true);
    try {
      const res = await fetchSwaggerFromUrl(swaggerUrl, {
        customHeaders: customHeaders(),
      });
      setProbed(res);
      if (!projectName.trim() && res.title) setProjectName(res.title);
      if (res.baseUrl || swaggerUrl) {
        setEnvKind(inferEnvKindFromUrl(res.baseUrl || swaggerUrl));
      }
      return res;
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      return null;
    } finally {
      setBusy(false);
    }
  };

  const applySwaggerOrCollection = async (
    openApiRes: OpenApiImportResult | null,
    col: ApiCollection | null,
    env: ApiEnvironment | undefined,
    srcUrl?: string,
  ) => {
    if (target === 'new-project') {
      if (openApiRes) {
        const bundle = buildProjectBundleFromSwagger({
          swagger: openApiRes,
          sourceUrl: srcUrl,
          projectName: projectName.trim() || openApiRes.title,
          envKind,
        });
        await onCommit({
          newProject: bundle.project,
          collection: bundle.collection,
          environment: bundle.environment,
        });
        return;
      }
      if (col) {
        const synthSwagger: OpenApiImportResult = {
          title: projectName.trim() || col.name,
          description: col.description,
          baseUrl: col.variables.find((v) => v.key === 'baseUrl')?.value ?? '',
          collection: col,
          environment: env,
        };
        const bundle = buildProjectBundleFromSwagger({
          swagger: synthSwagger,
          sourceUrl: srcUrl,
          projectName: projectName.trim() || col.name,
          envKind,
        });
        await onCommit({
          newProject: bundle.project,
          collection: bundle.collection,
          environment: bundle.environment,
        });
        return;
      }
    }

    if (target === 'existing-project' && selectedProjectId && col) {
      const nextCol: ApiCollection = {
        ...col,
        projectId: selectedProjectId,
        swaggerSourceUrl: srcUrl ?? col.swaggerSourceUrl,
      };
      const nextEnv = env ? { ...env, projectId: selectedProjectId } : undefined;
      const matchedCol = replaceExisting
        ? collections.find(
            (c) =>
              c.projectId === selectedProjectId &&
              (c.name.trim().toLowerCase() === nextCol.name.trim().toLowerCase() ||
                (srcUrl && c.swaggerSourceUrl === srcUrl)),
          )
        : undefined;
      await onCommit({
        collection: nextCol,
        environment: nextEnv,
        replaceCollectionId: matchedCol?.id,
      });
      return;
    }

    if (col) {
      await onCommit({ collection: col, environment: env });
    }
  };

  const handleConfirm = async () => {
    setErr('');
    if (source === 'url') {
      const res = probed && swaggerUrl.trim() ? probed : await probeUrl();
      if (!res) return;
      setBusy(true);
      try {
        await applySwaggerOrCollection(res, res.collection, res.environment, swaggerUrl.trim());
        onClose();
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(false);
      }
      return;
    }

    let raw = '';
    let fallbackName = '';
    if (source === 'file') {
      if (!file) return setErr('请选择 JSON 或 YAML 文件');
      raw = await file.text();
      fallbackName = file.name.replace(/\.(postman_collection|postman_environment|json|ya?ml)$/i, '');
    } else {
      raw = pasteText.trim();
      if (!raw) return setErr('请粘贴接口文档或 cURL 命令');
    }

    setBusy(true);
    try {
      const parsed = parseAnyApiImport(raw, { fallbackName });
      if (parsed.kind === 'curl') {
        await onCommit({ curlRequest: parsed.request });
        onClose();
        return;
      }
      if (parsed.kind === 'postman-environment') {
        const env =
          target === 'existing-project' && selectedProjectId
            ? { ...parsed.environment, projectId: selectedProjectId }
            : parsed.environment;
        await onCommit({ environment: env });
        onClose();
        return;
      }
      if (parsed.kind === 'openapi') {
        await applySwaggerOrCollection(
          {
            title: parsed.title,
            baseUrl: parsed.baseUrl ?? '',
            collection: parsed.collection,
            environment: parsed.environment,
          },
          parsed.collection,
          parsed.environment,
        );
        onClose();
        return;
      }
      await applySwaggerOrCollection(null, parsed.collection, parsed.environment);
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="导入接口 / Swagger 建项" onClose={onClose} wide>
      <div className="flex flex-col gap-4">
        <Segmented
          value={source}
          onChange={(v) => {
            setSource(v);
            setErr('');
          }}
          options={[
            { value: 'url', label: <><Globe size={14} /> Swagger 链接</> },
            { value: 'file', label: <><FileUp size={14} /> Postman / Swagger 文件</> },
            { value: 'paste', label: <><Upload size={14} /> 粘贴 JSON / YAML / cURL</> },
          ]}
        />

        {source === 'url' && (
          <div className="flex flex-col gap-2.5">
            <div className="flex gap-2">
              <Input
                autoFocus
                value={swaggerUrl}
                onChange={(e) => {
                  const v = e.target.value;
                  setSwaggerUrl(v);
                  setProbed(null);
                  if (v.trim()) setEnvKind(inferEnvKindFromUrl(v));
                }}
                placeholder="https://api.example.com/doc.html 或 /swagger-ui/index.html 或 /v3/api-docs"
                className="font-mono text-xs"
              />
              <Button
                variant="outline"
                className="shrink-0 whitespace-nowrap"
                disabled={busy || !swaggerUrl.trim()}
                onClick={() => void probeUrl()}
              >
                <RefreshCw size={14} className={busy ? 'animate-spin' : ''} /> 探测
              </Button>
            </div>

            <div className="flex items-center justify-between">
              <button
                type="button"
                onClick={() => setShowAuthHdr((s) => !s)}
                className="text-xs font-medium text-brand-600 hover:underline"
              >
                {showAuthHdr ? '收起认证请求头' : '+ 文档需认证请求头'}
              </button>
              {!networkEnabled && (
                <span className="text-[11px] text-amber-600">点击探测或导入将自动启用联网功能</span>
              )}
            </div>

            {showAuthHdr && (
              <div className="grid grid-cols-[150px_1fr] gap-2">
                <Input
                  value={hdrKey}
                  onChange={(e) => setHdrKey(e.target.value)}
                  placeholder="Authorization"
                  className="font-mono text-xs"
                />
                <Input
                  value={hdrVal}
                  onChange={(e) => setHdrVal(e.target.value)}
                  placeholder="Bearer xxx 或 Basic xxx"
                  className="font-mono text-xs"
                />
              </div>
            )}

            {probed && (
              <div className="flex items-center justify-between rounded-xl border border-emerald-200 bg-emerald-50/70 px-3.5 py-2.5 text-xs text-emerald-900">
                <div className="min-w-0">
                  <div className="truncate font-bold">{probed.title}</div>
                  <div className="mt-0.5 truncate font-mono text-[11px] text-emerald-700">
                    {countCollectionRequests(probed.collection.items)} 个接口
                    {probed.groupCount && probed.groupCount > 1 ? ` · ${probed.groupCount} 个分组` : ''}
                    {probed.baseUrl ? ` · ${probed.baseUrl}` : ''}
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {source === 'file' && (
          <div className="rounded-xl border border-dashed border-gray-300 bg-gray-50 p-5 text-center">
            <input
              ref={fileRef}
              type="file"
              accept=".json,.yaml,.yml,application/json,text/yaml"
              onChange={(e) => {
                setErr('');
                const f = e.target.files?.[0] ?? null;
                setFile(f);
                if (f && !projectName.trim()) {
                  setProjectName(
                    f.name.replace(/\.(postman_collection|postman_environment|json|ya?ml)$/i, ''),
                  );
                }
              }}
              className="hidden"
            />
            <Button variant="outline" onClick={() => fileRef.current?.click()}>
              <FileUp size={15} /> 选择文件（Postman / OpenAPI / Swagger）
            </Button>
            {file && (
              <div className="mt-2.5 flex items-center justify-center gap-2 text-xs text-gray-700">
                <span className="font-semibold">{file.name}</span>
                <button
                  type="button"
                  onClick={() => {
                    setFile(null);
                    if (fileRef.current) fileRef.current.value = '';
                  }}
                  className="text-rose-600 hover:underline"
                >
                  移除
                </button>
              </div>
            )}
          </div>
        )}

        {source === 'paste' && (
          <textarea
            autoFocus
            value={pasteText}
            onChange={(e) => setPasteText(e.target.value)}
            rows={7}
            placeholder="粘贴 Postman Collection/Environment JSON、Swagger/OpenAPI JSON 或 YAML、或 curl 命令"
            className="w-full rounded-xl border border-gray-300 bg-gray-50 p-3 font-mono text-xs outline-none focus:border-brand-500 focus:bg-surface"
          />
        )}

        {/* 落地位置 */}
        {!(source === 'paste' && /^curl\s+/i.test(pasteText.trim())) && (
          <div className="rounded-xl border border-gray-200 bg-gray-50/70 p-3.5">
            <div className="mb-2.5 flex flex-wrap items-center gap-2">
              <Segmented
                value={target}
                onChange={setTarget}
                options={[
                  { value: 'new-project', label: <><FolderPlus size={13} /> 新建项目</> },
                  ...(projects.length > 0
                    ? [{ value: 'existing-project' as const, label: <><Link2 size={13} /> 现有项目</> }]
                    : []),
                  { value: 'standalone', label: '独立集合' },
                ]}
              />
            </div>

            {target === 'new-project' && (
              <div className="flex flex-col gap-2.5">
                <Input
                  value={projectName}
                  onChange={(e) => setProjectName(e.target.value)}
                  placeholder={probed?.title || '项目名称（留空自动取文档标题）'}
                  className="bg-surface text-xs"
                />
                <div className="flex flex-wrap items-center gap-1.5">
                  {(Object.keys(ENV_KIND_LABELS) as EnvKind[]).map((k) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setEnvKind(k)}
                      className={cx(
                        'rounded-full px-2.5 py-1 text-[11px] font-bold transition',
                        ENV_KIND_COLORS[k],
                        envKind === k ? 'ring-2 ring-brand-400 ring-offset-1' : 'opacity-60 hover:opacity-100',
                      )}
                    >
                      {ENV_KIND_LABELS[k]}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {target === 'existing-project' && projects.length > 0 && (
              <div className="flex flex-col gap-2">
                <Select
                  value={selectedProjectId}
                  onChange={(e) => setSelectedProjectId(e.target.value)}
                  className="bg-surface text-xs"
                >
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </Select>
                <label className="flex items-center gap-2 text-xs text-gray-600">
                  <input
                    type="checkbox"
                    checked={replaceExisting}
                    onChange={(e) => setReplaceExisting(e.target.checked)}
                  />
                  同名或同源集合存在时直接更新覆盖
                </label>
              </div>
            )}
          </div>
        )}

        {err && <Banner tone="error">{err}</Banner>}

        <div className="flex justify-end gap-2">
          <Button variant="subtle" onClick={onClose}>
            取消
          </Button>
          <Button disabled={busy} onClick={() => void handleConfirm()}>
            {busy
              ? '处理中…'
              : target === 'new-project' && !(source === 'paste' && /^curl\s+/i.test(pasteText.trim()))
                ? '新建项目并导入'
                : '导入'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/** Postman 导出弹窗：可导出单个集合（v2.1）或环境变量 JSON */
export function ApiExportModal({
  collections,
  environments,
  defaultCollectionId,
  onExportCollection,
  onExportEnvironment,
  onClose,
}: {
  collections: ApiCollection[];
  environments: ApiEnvironment[];
  defaultCollectionId?: string;
  onExportCollection: (col: ApiCollection) => void;
  onExportEnvironment: (env: ApiEnvironment) => void;
  onClose: () => void;
}) {
  const [colId, setColId] = useState(defaultCollectionId || collections[0]?.id || '');
  const [envId, setEnvId] = useState(environments[0]?.id || '');

  return (
    <Modal title="导出 Postman 格式" onClose={onClose}>
      <div className="flex flex-col gap-4">
        <div className="rounded-xl border border-gray-200 bg-gray-50/70 p-3.5">
          <div className="mb-2 text-xs font-bold text-gray-700">Postman Collection v2.1</div>
          {collections.length === 0 ? (
            <p className="text-xs text-gray-400">暂无接口集合</p>
          ) : (
            <div className="flex gap-2">
              <Select value={colId} onChange={(e) => setColId(e.target.value)} className="bg-surface text-xs">
                {collections.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}（{countCollectionRequests(c.items)}）
                  </option>
                ))}
              </Select>
              <Button
                className="shrink-0 whitespace-nowrap"
                onClick={() => {
                  const hit = collections.find((c) => c.id === colId);
                  if (hit) onExportCollection(hit);
                }}
              >
                <Download size={14} /> 导出
              </Button>
            </div>
          )}
        </div>

        <div className="rounded-xl border border-gray-200 bg-gray-50/70 p-3.5">
          <div className="mb-2 text-xs font-bold text-gray-700">Postman Environment</div>
          {environments.length === 0 ? (
            <p className="text-xs text-gray-400">暂无自定义环境变量</p>
          ) : (
            <div className="flex gap-2">
              <Select value={envId} onChange={(e) => setEnvId(e.target.value)} className="bg-surface text-xs">
                {environments.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name}（{e.variables.length}）
                  </option>
                ))}
              </Select>
              <Button
                variant="outline"
                className="shrink-0 whitespace-nowrap"
                onClick={() => {
                  const hit = environments.find((e) => e.id === envId);
                  if (hit) onExportEnvironment(hit);
                }}
              >
                <Download size={14} /> 导出
              </Button>
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}

/** 集合级认证与集合变量配置弹窗 */
export function CollectionSettingsModal({
  collection,
  projects,
  onSave,
  onClose,
}: {
  collection: ApiCollection;
  projects: Project[];
  onSave: (patch: Partial<ApiCollection>) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(collection.name);
  const [projectId, setProjectId] = useState(collection.projectId ?? '');
  const [swaggerUrl, setSwaggerUrl] = useState(collection.swaggerSourceUrl ?? '');
  const [authType, setAuthType] = useState<'none' | 'bearer' | 'basic' | 'apikey'>(
    collection.auth && collection.auth.type !== 'inherit' ? collection.auth.type : 'none',
  );
  const [bearerToken, setBearerToken] = useState(
    collection.auth?.type === 'bearer' ? collection.auth.token : '{{token}}',
  );
  const [basicUser, setBasicUser] = useState(
    collection.auth?.type === 'basic' ? collection.auth.username : '',
  );
  const [basicPass, setBasicPass] = useState(
    collection.auth?.type === 'basic' ? collection.auth.password : '',
  );
  const [apiKeyName, setApiKeyName] = useState(
    collection.auth?.type === 'apikey' ? collection.auth.key : 'X-Api-Key',
  );
  const [apiKeyVal, setApiKeyVal] = useState(
    collection.auth?.type === 'apikey' ? collection.auth.value : '{{apiKey}}',
  );
  const [apiKeyIn, setApiKeyIn] = useState<'header' | 'query'>(
    collection.auth?.type === 'apikey' ? collection.auth.in : 'header',
  );
  const [vars, setVars] = useState(collection.variables);

  return (
    <Modal title="集合设置" onClose={onClose} wide>
      <div className="flex flex-col gap-3.5">
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="集合名称"
            className="text-xs"
          />
          <Select value={projectId} onChange={(e) => setProjectId(e.target.value)} className="text-xs">
            <option value="">不关联项目</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                关联项目：{p.name}
              </option>
            ))}
          </Select>
        </div>

        <Input
          value={swaggerUrl}
          onChange={(e) => setSwaggerUrl(e.target.value)}
          placeholder="Swagger 同步源 URL（可选，配置后可一键增量拉取更新）"
          className="font-mono text-xs"
        />

        <div className="rounded-xl border border-gray-200 bg-gray-50/70 p-3">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-xs font-bold text-gray-700">集合默认认证</span>
            <Segmented
              value={authType}
              onChange={setAuthType}
              options={[
                { value: 'none', label: '无' },
                { value: 'bearer', label: 'Bearer' },
                { value: 'basic', label: 'Basic' },
                { value: 'apikey', label: 'API Key' },
              ]}
            />
          </div>
          {authType === 'bearer' && (
            <Input
              value={bearerToken}
              onChange={(e) => setBearerToken(e.target.value)}
              placeholder="Token，支持 {{token}}"
              className="bg-surface font-mono text-xs"
            />
          )}
          {authType === 'basic' && (
            <div className="grid grid-cols-2 gap-2">
              <Input
                value={basicUser}
                onChange={(e) => setBasicUser(e.target.value)}
                placeholder="Username"
                className="bg-surface font-mono text-xs"
              />
              <Input
                value={basicPass}
                onChange={(e) => setBasicPass(e.target.value)}
                placeholder="Password"
                className="bg-surface font-mono text-xs"
              />
            </div>
          )}
          {authType === 'apikey' && (
            <div className="grid grid-cols-[1fr_1fr_110px] gap-2">
              <Input
                value={apiKeyName}
                onChange={(e) => setApiKeyName(e.target.value)}
                placeholder="Header / Query 名"
                className="bg-surface font-mono text-xs"
              />
              <Input
                value={apiKeyVal}
                onChange={(e) => setApiKeyVal(e.target.value)}
                placeholder="值，如 {{apiKey}}"
                className="bg-surface font-mono text-xs"
              />
              <Select
                value={apiKeyIn}
                onChange={(e) => setApiKeyIn(e.target.value as 'header' | 'query')}
                className="bg-surface text-xs"
              >
                <option value="header">Header</option>
                <option value="query">Query</option>
              </Select>
            </div>
          )}
        </div>

        <div className="rounded-xl border border-gray-200 bg-gray-50/70 p-3">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-xs font-bold text-gray-700">集合变量</span>
            <button
              type="button"
              onClick={() =>
                setVars((v) => [...v, { id: crypto.randomUUID(), key: '', value: '', enabled: true }])
              }
              className="flex items-center gap-1 text-xs font-semibold text-brand-600 hover:underline"
            >
              <Plus size={13} /> 添加
            </button>
          </div>
          <div className="max-h-48 space-y-1.5 overflow-auto">
            {vars.map((row) => (
              <div key={row.id} className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={row.enabled}
                  onChange={(e) =>
                    setVars((list) =>
                      list.map((r) => (r.id === row.id ? { ...r, enabled: e.target.checked } : r)),
                    )
                  }
                />
                <Input
                  value={row.key}
                  onChange={(e) =>
                    setVars((list) =>
                      list.map((r) => (r.id === row.id ? { ...r, key: e.target.value } : r)),
                    )
                  }
                  placeholder="变量名，如 baseUrl"
                  className="w-[38%] bg-surface py-1.5 font-mono text-xs"
                />
                <Input
                  value={row.value}
                  onChange={(e) =>
                    setVars((list) =>
                      list.map((r) => (r.id === row.id ? { ...r, value: e.target.value } : r)),
                    )
                  }
                  placeholder="变量值"
                  className="flex-1 bg-surface py-1.5 font-mono text-xs"
                />
                <button
                  type="button"
                  onClick={() => setVars((list) => list.filter((r) => r.id !== row.id))}
                  className="rounded p-1.5 text-gray-400 hover:bg-rose-50 hover:text-rose-600"
                >
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
          </div>
        </div>

        <div className="flex justify-end gap-2">
          <Button variant="subtle" onClick={onClose}>
            取消
          </Button>
          <Button
            disabled={!name.trim()}
            onClick={() => {
              const auth =
                authType === 'bearer'
                  ? { type: 'bearer' as const, token: bearerToken }
                  : authType === 'basic'
                    ? { type: 'basic' as const, username: basicUser, password: basicPass }
                    : authType === 'apikey'
                      ? { type: 'apikey' as const, key: apiKeyName, value: apiKeyVal, in: apiKeyIn }
                      : { type: 'none' as const };
              onSave({
                name: name.trim(),
                projectId: projectId || undefined,
                swaggerSourceUrl: swaggerUrl.trim() || undefined,
                auth,
                variables: vars.filter((v) => v.key.trim()),
                updatedAt: Date.now(),
              });
              onClose();
            }}
          >
            保存
          </Button>
        </div>
      </div>
    </Modal>
  );
}
