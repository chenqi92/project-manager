import { useEffect, useMemo, useRef, useState } from 'react';
import { browser } from 'wxt/browser';
import {
  Braces,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FilePlus2,
  Folder,
  FolderOpen,
  FolderPlus,
  Globe,
  History,
  Layers,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  Plus,
  RefreshCw,
  Save,
  Search,
  Settings2,
  Square,
  Terminal,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { Button, Input, Modal, Select, Segmented, Toggle, cx } from '@/components/ui';
import { useDialog } from '@/components/Dialog';
import {
  apiUid,
  cloneApiTreeNode,
  countCollectionRequests,
  findRequestInCollections,
  HTTP_METHODS,
  METHOD_BADGE_CLASS,
  METHOD_TEXT_CLASS,
  newApiCollection,
  newApiEnvironment,
  newApiFolder,
  newApiKv,
  newApiRequest,
  type ApiAuth,
  type ApiBodyMode,
  type ApiCollection,
  type ApiEnvironment,
  type ApiFolderItem,
  type ApiHistoryEntry,
  type ApiKeyValue,
  type ApiRawLanguage,
  type ApiRequestItem,
  type ApiResponseSnapshot,
  type ApiTreeNode,
  type ApiVarExtraction,
  type HttpMethod,
} from '@/lib/api-types';
import {
  buildFinalUrl,
  buildVariableMap,
  composeUrlWithQuery,
  executeApiRequest,
  interpolateVariables,
  resolveEffectiveAuth,
  splitUrlAndQuery,
  syncPathParamsWithUrl,
} from '@/lib/api-runner';
import {
  exportPostmanCollection,
  exportPostmanEnvironment,
  fetchSwaggerFromUrl,
  parseCurlCommand,
  toCurlCommand,
} from '@/lib/api-interop';
import { ENV_KIND_LABELS } from '@/lib/vault-ops';
import type { VaultData } from '@/lib/types';
import { JsonTreeView, parseJson } from './JsonView';
import {
  ApiExportModal,
  ApiImportModal,
  CollectionSettingsModal,
  type ApiImportCommitPayload,
  type ImportSourceMode,
  type ImportTargetMode,
} from './ApiImportModal';

const HISTORY_STORAGE_KEY = 'apiWorkbenchHistory';
const MAX_HISTORY = 60;

const HEADER_NAMES = [
  'Accept',
  'Accept-Language',
  'Authorization',
  'Cache-Control',
  'Content-Type',
  'Cookie',
  'Origin',
  'Referer',
  'User-Agent',
  'X-Api-Key',
  'X-CSRF-Token',
  'X-Requested-With',
  'X-Tenant-Id',
];

const HEADER_PRESETS: Array<{ label: string; key: string; value: string }> = [
  { label: 'JSON', key: 'Content-Type', value: 'application/json' },
  { label: 'Form', key: 'Content-Type', value: 'application/x-www-form-urlencoded' },
  { label: 'Accept JSON', key: 'Accept', value: 'application/json' },
  { label: 'Bearer', key: 'Authorization', value: 'Bearer {{token}}' },
];

interface OpenTab {
  tabId: string;
  /** 若绑定到集合内某个请求则为该 request.id；未保存的草稿请求为 undefined */
  savedRequestId?: string;
  collectionId?: string;
  draft: ApiRequestItem;
  dirty: boolean;
  resp: ApiResponseSnapshot | null;
  err: string;
  busy: boolean;
}

type SideTab = 'collections' | 'history' | 'envs';
type ReqSection = 'params' | 'auth' | 'headers' | 'body' | 'extract';
type RespSection = 'pretty' | 'raw' | 'preview' | 'headers' | 'curl';

function downloadJson(filename: string, obj: unknown): void {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function makeScratchTab(partial?: Partial<ApiRequestItem>): OpenTab {
  const req = newApiRequest({
    name: '新建请求',
    method: 'GET',
    url: '',
    auth: { type: 'none' },
    ...partial,
  });
  return {
    tabId: apiUid(),
    draft: req,
    dirty: false,
    resp: null,
    err: '',
    busy: false,
  };
}

export function ApiWorkbench({
  data,
  onUpdate,
  onCopy,
  onFlash,
  networkEnabled,
  onEnableNetwork,
  focusProjectId,
  initialImportModal,
  onClearInitialImport,
  onSelectProject,
  compact,
}: {
  data: VaultData;
  onUpdate: (recipe: (d: VaultData) => void) => Promise<void>;
  onCopy: (text: string, what: string) => void;
  onFlash?: (msg: string) => void;
  networkEnabled: boolean;
  onEnableNetwork: () => void;
  focusProjectId?: string | null;
  initialImportModal?: {
    source?: ImportSourceMode;
    target?: ImportTargetMode;
    swaggerUrl?: string;
    projectId?: string;
  } | null;
  onClearInitialImport?: () => void;
  onSelectProject?: (projectId: string) => void;
  compact?: boolean;
}) {
  const { confirm, prompt } = useDialog();
  const collections = data.apiCollections ?? [];
  const environments = data.apiEnvironments ?? [];
  const globals = data.apiGlobalVariables ?? [];
  const projects = data.projects ?? [];

  const [sideOpen, setSideOpen] = useState(!compact);
  const [sideTab, setSideTab] = useState<SideTab>('collections');
  const [projectFilter, setProjectFilter] = useState<string>(focusProjectId ?? '');
  const [treeQuery, setTreeQuery] = useState('');
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => {
    const init = new Set<string>();
    for (const c of collections.slice(0, 4)) init.add(c.id);
    return init;
  });

  // 环境选择：支持自定义 ApiEnvironment id（env:xxx）或从项目链接自动派生的虚拟环境（projlink:linkId）
  const [activeEnvKey, setActiveEnvKey] = useState<string>(() => {
    if (focusProjectId) {
      const hit = environments.find((e) => e.projectId === focusProjectId);
      if (hit) return `env:${hit.id}`;
    }
    return environments[0] ? `env:${environments[0].id}` : '';
  });
  const [envPopoverOpen, setEnvPopoverOpen] = useState(false);

  // 多请求 Tab
  const [tabs, setTabs] = useState<OpenTab[]>(() => {
    const firstCol = focusProjectId
      ? collections.find((c) => c.projectId === focusProjectId) ?? collections[0]
      : collections[0];
    const firstReq = firstCol ? findFirstRequest(firstCol.items) : null;
    if (firstCol && firstReq) {
      return [
        {
          tabId: apiUid(),
          savedRequestId: firstReq.id,
          collectionId: firstCol.id,
          draft: structuredClone(firstReq),
          dirty: false,
          resp: null,
          err: '',
          busy: false,
        },
      ];
    }
    return [makeScratchTab()];
  });
  const [activeTabId, setActiveTabId] = useState<string>(() => tabs[0]!.tabId);

  const [reqSection, setReqSection] = useState<ReqSection>('params');
  const [respSection, setRespSection] = useState<RespSection>('pretty');
  const [headersBulkMode, setHeadersBulkMode] = useState(false);
  const [headersBulkText, setHeadersBulkText] = useState('');
  const [history, setHistory] = useState<ApiHistoryEntry[]>([]);

  // 弹窗控制
  const [importModal, setImportModal] = useState<{
    source: ImportSourceMode;
    target: ImportTargetMode;
    swaggerUrl?: string;
    projectId?: string;
  } | null>(null);
  const [exportModalColId, setExportModalColId] = useState<string | null>(null);
  const [editingColId, setEditingColId] = useState<string | null>(null);
  const [saveAsModalOpen, setSaveAsModalOpen] = useState(false);
  const [syncingColId, setSyncingColId] = useState<string | null>(null);

  // form-data 文件字段的内存 File 引用（`${tabId}:${rowId}` -> File）
  const filesRef = useRef<Record<string, File | undefined>>({});
  // 每个 tab 的进行中请求 AbortController
  const abortersRef = useRef<Record<string, AbortController | undefined>>({});

  const notify = (m: string) => onFlash?.(m);

  // 加载本地历史
  useEffect(() => {
    browser.storage.local
      .get(HISTORY_STORAGE_KEY)
      .then((r) => {
        const list = r[HISTORY_STORAGE_KEY];
        if (Array.isArray(list)) setHistory(list as ApiHistoryEntry[]);
      })
      .catch(() => {});
  }, []);

  // 外部聚焦某个项目时联动筛选与环境
  useEffect(() => {
    if (!focusProjectId) return;
    setProjectFilter(focusProjectId);
    const matchingCols = collections.filter((c) => c.projectId === focusProjectId);
    if (matchingCols.length > 0) {
      setExpandedIds((prev) => {
        const next = new Set(prev);
        for (const c of matchingCols) next.add(c.id);
        return next;
      });
    }
    const matchingEnv = environments.find((e) => e.projectId === focusProjectId);
    if (matchingEnv) {
      setActiveEnvKey(`env:${matchingEnv.id}`);
    } else {
      const proj = projects.find((p) => p.id === focusProjectId);
      const firstLink = proj?.environments.flatMap((e) => e.links).find((l) => l.url);
      if (firstLink) setActiveEnvKey(`projlink:${firstLink.id}`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusProjectId]);

  // 外部触发的导入弹窗（如「Swagger 建项」按钮或 Popup 检测到 Swagger 页跳入）
  useEffect(() => {
    if (!initialImportModal) return;
    setImportModal({
      source: initialImportModal.source ?? 'url',
      target: initialImportModal.target ?? 'new-project',
      swaggerUrl: initialImportModal.swaggerUrl,
      projectId: initialImportModal.projectId,
    });
    onClearInitialImport?.();
  }, [initialImportModal, onClearInitialImport]);

  const activeTab = tabs.find((t) => t.tabId === activeTabId) ?? tabs[0]!;

  // 派生项目链接虚拟环境（让已有项目的开发/测试/生产地址无需手动建环境即可作为 {{baseUrl}} 切换）
  const derivedProjectEnvs = useMemo(() => {
    const out: Array<{ key: string; label: string; projectId: string; baseUrl: string }> = [];
    for (const p of projects) {
      for (const e of p.environments) {
        for (const l of e.links) {
          if (!l.url) continue;
          let originOrBase = l.url.trim().replace(/\/+$/, '');
          try {
            const u = new URL(originOrBase);
            originOrBase = `${u.origin}${u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '')}`;
          } catch {
            // keep raw
          }
          const envKind = l.envKind ?? e.kind;
          out.push({
            key: `projlink:${l.id}`,
            label: `${p.name} · ${ENV_KIND_LABELS[envKind]} (${l.name})`,
            projectId: p.id,
            baseUrl: originOrBase,
          });
        }
      }
    }
    return out;
  }, [projects]);

  const activeEnvironment = useMemo<ApiEnvironment | null>(() => {
    if (activeEnvKey.startsWith('env:')) {
      const id = activeEnvKey.slice(4);
      return environments.find((e) => e.id === id) ?? null;
    }
    return null;
  }, [activeEnvKey, environments]);

  const activeDerivedBaseUrl = useMemo<string | undefined>(() => {
    if (activeEnvKey.startsWith('projlink:')) {
      return derivedProjectEnvs.find((x) => x.key === activeEnvKey)?.baseUrl;
    }
    return undefined;
  }, [activeEnvKey, derivedProjectEnvs]);

  // 当前请求所属集合与父文件夹链
  const savedContext = useMemo(() => {
    if (activeTab.savedRequestId) {
      const found = findRequestInCollections(collections, activeTab.savedRequestId);
      if (found) return found;
    }
    if (activeTab.collectionId) {
      const col = collections.find((c) => c.id === activeTab.collectionId);
      if (col) return { collection: col, folderPath: [] as ApiFolderItem[], request: activeTab.draft };
    }
    return null;
  }, [collections, activeTab]);

  const variableMap = useMemo(
    () =>
      buildVariableMap({
        globals,
        collection: savedContext?.collection ?? null,
        environment: activeEnvironment,
        extra: activeDerivedBaseUrl ? { baseUrl: activeDerivedBaseUrl } : undefined,
      }),
    [globals, savedContext, activeEnvironment, activeDerivedBaseUrl],
  );

  const effectiveAuth = useMemo(
    () =>
      resolveEffectiveAuth(
        activeTab.draft,
        savedContext?.folderPath ?? [],
        savedContext?.collection ?? null,
      ),
    [activeTab.draft, savedContext],
  );

  const previewFinalUrl = useMemo(() => {
    const raw = activeTab.draft.url.trim();
    if (!raw) return '';
    try {
      return buildFinalUrl(activeTab.draft, variableMap, effectiveAuth);
    } catch {
      return interpolateVariables(raw, variableMap);
    }
  }, [activeTab.draft, variableMap, effectiveAuth]);

  const unresolvedVars = useMemo(() => {
    const matches = previewFinalUrl.match(/\{\{[^{}]+\}\}/g);
    return matches ? [...new Set(matches)] : [];
  }, [previewFinalUrl]);

  // 更新当前 Tab 草稿
  const patchDraft = (updater: (req: ApiRequestItem) => void, markDirty = true) => {
    setTabs((prev) =>
      prev.map((t) => {
        if (t.tabId !== activeTab.tabId) return t;
        const nextDraft = structuredClone(t.draft);
        updater(nextDraft);
        nextDraft.updatedAt = Date.now();
        return { ...t, draft: nextDraft, dirty: markDirty ? true : t.dirty };
      }),
    );
  };

  // 打开集合中的请求
  const openRequestInTab = (colId: string, req: ApiRequestItem) => {
    const existing = tabs.find((t) => t.savedRequestId === req.id);
    if (existing) {
      setActiveTabId(existing.tabId);
      return;
    }
    const newTab: OpenTab = {
      tabId: apiUid(),
      savedRequestId: req.id,
      collectionId: colId,
      draft: structuredClone(req),
      dirty: false,
      resp: null,
      err: '',
      busy: false,
    };
    setTabs((prev) => [...prev, newTab]);
    setActiveTabId(newTab.tabId);
  };

  const closeTab = (tabId: string) => {
    abortersRef.current[tabId]?.abort();
    delete abortersRef.current[tabId];
    setTabs((prev) => {
      const next = prev.filter((t) => t.tabId !== tabId);
      if (next.length === 0) {
        const fresh = makeScratchTab();
        setActiveTabId(fresh.tabId);
        return [fresh];
      }
      if (activeTabId === tabId) {
        setActiveTabId(next[next.length - 1]!.tabId);
      }
      return next;
    });
  };

  // 保存当前请求回集合（若尚未归属集合则弹出另存面板）
  const saveCurrentRequest = async () => {
    if (activeTab.savedRequestId && activeTab.collectionId) {
      const targetId = activeTab.savedRequestId;
      const colId = activeTab.collectionId;
      const snapshot = structuredClone(activeTab.draft);
      snapshot.updatedAt = Date.now();
      await onUpdate((d) => {
        const col = (d.apiCollections ?? []).find((c) => c.id === colId);
        if (!col) return;
        if (replaceRequestInTree(col.items, targetId, snapshot)) {
          col.updatedAt = Date.now();
        }
      });
      setTabs((prev) =>
        prev.map((t) => (t.tabId === activeTab.tabId ? { ...t, dirty: false } : t)),
      );
      notify('接口已保存');
      return;
    }
    setSaveAsModalOpen(true);
  };

  // 发送请求
  const sendCurrentRequest = async () => {
    const tabId = activeTab.tabId;
    if (activeTab.busy) {
      abortersRef.current[tabId]?.abort();
      return;
    }

    if (!networkEnabled) {
      onEnableNetwork();
    }

    const controller = new AbortController();
    abortersRef.current[tabId] = controller;

    setTabs((prev) =>
      prev.map((t) => (t.tabId === tabId ? { ...t, busy: true, err: '', resp: null } : t)),
    );

    const reqFiles: Record<string, File | undefined> = {};
    for (const row of activeTab.draft.body.formData ?? []) {
      const f = filesRef.current[`${tabId}:${row.id}`];
      if (f) reqFiles[row.id] = f;
    }

    try {
      const resp = await executeApiRequest({
        request: activeTab.draft,
        vars: variableMap,
        effectiveAuth,
        files: reqFiles,
        signal: controller.signal,
      });

      setTabs((prev) =>
        prev.map((t) => (t.tabId === tabId ? { ...t, busy: false, resp, err: '' } : t)),
      );

      // 自动切换合适的响应视图
      if (resp.imageDataUrl) setRespSection('preview');
      else if (parseJson(resp.text).ok) setRespSection('pretty');
      else if (resp.contentType.includes('html')) setRespSection('raw');
      else setRespSection('raw');

      // 应用后置提取变量
      if (resp.extractedVars && resp.extractedVars.length > 0) {
        await applyExtractedVariables(resp.extractedVars);
      }

      // 记录本地历史
      const entry: ApiHistoryEntry = {
        id: apiUid(),
        timestamp: Date.now(),
        method: activeTab.draft.method,
        url: resp.finalUrl || activeTab.draft.url,
        name: activeTab.draft.name,
        status: resp.status,
        timeMs: resp.timeMs,
        sizeBytes: resp.sizeBytes,
        request: structuredClone(activeTab.draft),
      };
      setHistory((prev) => {
        const next = [entry, ...prev].slice(0, MAX_HISTORY);
        browser.storage.local.set({ [HISTORY_STORAGE_KEY]: next }).catch(() => {});
        return next;
      });
    } catch (e) {
      const aborted = controller.signal.aborted;
      const msg = aborted ? '请求已取消' : e instanceof Error ? e.message : String(e);
      setTabs((prev) =>
        prev.map((t) => (t.tabId === tabId ? { ...t, busy: false, err: msg } : t)),
      );
    } finally {
      delete abortersRef.current[tabId];
    }
  };

  const applyExtractedVariables = async (
    extracted: Array<{ variable: string; value: string; target: 'env' | 'collection' }>,
  ) => {
    const colId = savedContext?.collection.id;
    const envId = activeEnvironment?.id;
    await onUpdate((d) => {
      const envs = d.apiEnvironments ?? (d.apiEnvironments = []);
      const cols = d.apiCollections ?? (d.apiCollections = []);
      for (const item of extracted) {
        if (item.target === 'collection' && colId) {
          const col = cols.find((c) => c.id === colId);
          if (col) {
            upsertKv(col.variables, item.variable, item.value);
            col.updatedAt = Date.now();
            continue;
          }
        }
        let env = envId ? envs.find((e) => e.id === envId) : envs[0];
        if (!env) {
          env = newApiEnvironment({ name: '默认环境', variables: [] });
          envs.push(env);
          setActiveEnvKey(`env:${env.id}`);
        }
        upsertKv(env.variables, item.variable, item.value);
        env.updatedAt = Date.now();
      }
    });
    notify(`已自动更新变量：${extracted.map((x) => `{{${x.variable}}}`).join(', ')}`);
  };

  // 快捷键：Ctrl/Cmd+S 保存，Ctrl/Cmd+Enter 发送
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void saveCurrentRequest();
      } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        void sendCurrentRequest();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  // 处理导入提交（Swagger 建项 / Postman / OpenAPI / cURL）
  const handleImportCommit = async (payload: ApiImportCommitPayload) => {
    if (payload.curlRequest) {
      const t = makeScratchTab(payload.curlRequest);
      setTabs((prev) => [...prev, t]);
      setActiveTabId(t.tabId);
      notify('已解析 cURL 请求');
      return;
    }

    let openedCol: ApiCollection | null = null;
    let nextEnvId = '';
    let createdProjectId = '';

    await onUpdate((d) => {
      if (payload.newProject) {
        d.projects.push(payload.newProject);
        createdProjectId = payload.newProject.id;
      }
      if (payload.collection) {
        const cols = d.apiCollections ?? (d.apiCollections = []);
        if (payload.replaceCollectionId) {
          const idx = cols.findIndex((c) => c.id === payload.replaceCollectionId);
          if (idx >= 0) {
            const merged = { ...payload.collection, id: cols[idx]!.id, updatedAt: Date.now() };
            cols[idx] = merged;
            openedCol = merged;
          } else {
            cols.push(payload.collection);
            openedCol = payload.collection;
          }
        } else {
          cols.push(payload.collection);
          openedCol = payload.collection;
        }
      }
      if (payload.environment) {
        const envs = d.apiEnvironments ?? (d.apiEnvironments = []);
        const existing = envs.find(
          (e) =>
            e.name.trim().toLowerCase() === payload.environment!.name.trim().toLowerCase() &&
            e.projectId === payload.environment!.projectId,
        );
        if (existing) {
          existing.variables = payload.environment.variables;
          existing.updatedAt = Date.now();
          nextEnvId = existing.id;
        } else {
          envs.push(payload.environment);
          nextEnvId = payload.environment.id;
        }
      }
    });

    if (createdProjectId) {
      setProjectFilter(createdProjectId);
      onSelectProject?.(createdProjectId);
    }
    if (nextEnvId) setActiveEnvKey(`env:${nextEnvId}`);
    if (openedCol) {
      const col: ApiCollection = openedCol;
      setExpandedIds((prev) => new Set([...prev, col.id]));
      const firstReq = findFirstRequest(col.items);
      if (firstReq) openRequestInTab(col.id, firstReq);
      notify(
        createdProjectId
          ? `已创建项目并导入 ${countCollectionRequests(col.items)} 个接口`
          : `已导入集合「${col.name}」（${countCollectionRequests(col.items)} 个接口）`,
      );
    } else if (payload.environment) {
      notify(`已导入环境「${payload.environment.name}」`);
    }
  };

  // 从已记住的 Swagger URL 一键重新同步集合
  const resyncSwaggerCollection = async (col: ApiCollection) => {
    if (!col.swaggerSourceUrl || syncingColId) return;
    if (!networkEnabled) onEnableNetwork();
    setSyncingColId(col.id);
    try {
      const res = await fetchSwaggerFromUrl(col.swaggerSourceUrl, { projectId: col.projectId });
      await onUpdate((d) => {
        const target = (d.apiCollections ?? []).find((c) => c.id === col.id);
        if (!target) return;
        target.items = res.collection.items;
        target.updatedAt = Date.now();
      });
      notify(`已从 Swagger 同步最新接口（${countCollectionRequests(res.collection.items)} 个）`);
    } catch (e) {
      notify('Swagger 同步失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setSyncingColId(null);
    }
  };

  // 集合与树增删改
  const createCollection = async () => {
    const name = await prompt({
      title: '新建接口集合',
      placeholder: '例如：用户中心 API',
    });
    if (!name?.trim()) return;
    const col = newApiCollection({
      name: name.trim(),
      projectId: projectFilter || undefined,
      variables: [newApiKv({ key: 'baseUrl', value: 'http://localhost:8080', enabled: true })],
    });
    await onUpdate((d) => {
      const cols = d.apiCollections ?? (d.apiCollections = []);
      cols.push(col);
    });
    setExpandedIds((prev) => new Set([...prev, col.id]));
  };

  const addRequestToTree = async (colId: string, folderId?: string) => {
    const req = newApiRequest({
      name: '新建请求',
      method: 'GET',
      url: '{{baseUrl}}/',
      auth: { type: 'inherit' },
    });
    await onUpdate((d) => {
      const col = (d.apiCollections ?? []).find((c) => c.id === colId);
      if (!col) return;
      if (!folderId) {
        col.items.push(req);
      } else {
        const folder = findFolderInTree(col.items, folderId);
        folder?.items.push(req);
      }
      col.updatedAt = Date.now();
    });
    setExpandedIds((prev) => new Set([...prev, colId, ...(folderId ? [folderId] : [])]));
    openRequestInTab(colId, req);
  };

  const addFolderToTree = async (colId: string, parentFolderId?: string) => {
    const name = await prompt({ title: '新建目录', placeholder: '例如：订单模块' });
    if (!name?.trim()) return;
    const folder = newApiFolder({ name: name.trim() });
    await onUpdate((d) => {
      const col = (d.apiCollections ?? []).find((c) => c.id === colId);
      if (!col) return;
      if (!parentFolderId) col.items.push(folder);
      else findFolderInTree(col.items, parentFolderId)?.items.push(folder);
      col.updatedAt = Date.now();
    });
    setExpandedIds((prev) => new Set([...prev, colId, ...(parentFolderId ? [parentFolderId] : []), folder.id]));
  };

  const deleteCollection = async (col: ApiCollection) => {
    const ok = await confirm({
      message: `删除集合「${col.name}」及其全部接口？`,
      danger: true,
    });
    if (!ok) return;
    await onUpdate((d) => {
      d.apiCollections = (d.apiCollections ?? []).filter((c) => c.id !== col.id);
      d.tombstones = d.tombstones ?? [];
      d.tombstones.push({ id: col.id, deletedAt: Math.max(Date.now(), col.updatedAt + 1) });
    });
  };

  const deleteTreeNode = async (colId: string, nodeId: string, label: string) => {
    if (!(await confirm({ message: `删除「${label}」？`, danger: true }))) return;
    await onUpdate((d) => {
      const col = (d.apiCollections ?? []).find((c) => c.id === colId);
      if (col && removeNodeFromTree(col.items, nodeId)) {
        col.updatedAt = Date.now();
      }
    });
  };

  const duplicateRequestNode = async (colId: string, req: ApiRequestItem) => {
    const copy = cloneApiTreeNode(req) as ApiRequestItem;
    copy.name = `${req.name} (副本)`;
    await onUpdate((d) => {
      const col = (d.apiCollections ?? []).find((c) => c.id === colId);
      if (!col) return;
      if (!insertAfterInTree(col.items, req.id, copy)) col.items.push(copy);
      col.updatedAt = Date.now();
    });
    openRequestInTab(colId, copy);
  };

  const renameTreeNode = async (colId: string, nodeId: string, currentName: string) => {
    const next = await prompt({ title: '重命名', defaultValue: currentName });
    if (!next?.trim()) return;
    await onUpdate((d) => {
      const col = (d.apiCollections ?? []).find((c) => c.id === colId);
      if (col && renameNodeInTree(col.items, nodeId, next.trim())) {
        col.updatedAt = Date.now();
      }
    });
  };

  // URL 输入框变化：同步 Query 参数与 Path 参数，且支持直接粘贴 curl 命令一键转换！
  const handleUrlInput = (rawVal: string) => {
    if (/^\s*curl\s+/i.test(rawVal)) {
      try {
        const parsed = parseCurlCommand(rawVal);
        patchDraft((d) => {
          d.method = parsed.method;
          d.url = parsed.url;
          d.queryParams = parsed.queryParams;
          d.pathParams = parsed.pathParams;
          d.headers = parsed.headers;
          if (parsed.auth.type !== 'none') d.auth = parsed.auth;
          d.body = parsed.body;
          if (parsed.sendCookies) d.sendCookies = true;
        });
        notify('已自动解析粘贴的 cURL 命令');
        return;
      } catch {
        // 解析失败则按普通文本写入
      }
    }

    patchDraft((d) => {
      d.url = rawVal;
      d.pathParams = syncPathParamsWithUrl(rawVal, d.pathParams);
      if (rawVal.includes('?')) {
        const { query } = splitUrlAndQuery(rawVal);
        const disabledOld = d.queryParams.filter((q) => !q.enabled);
        d.queryParams = [...query, ...disabledOld];
      } else if (d.queryParams.some((q) => q.enabled)) {
        d.queryParams = d.queryParams.filter((q) => !q.enabled);
      }
    });
  };

  const updateQueryParams = (nextRows: ApiKeyValue[]) => {
    patchDraft((d) => {
      d.queryParams = nextRows;
      d.url = composeUrlWithQuery(d.url, nextRows);
    });
  };

  // 过滤后的集合树
  const filteredCollections = useMemo(() => {
    const byProj = projectFilter
      ? collections.filter((c) => c.projectId === projectFilter)
      : collections;
    const q = treeQuery.trim().toLowerCase();
    if (!q) return byProj;
    return byProj
      .map((c) => {
        if (c.name.toLowerCase().includes(q)) return c;
        const filteredItems = filterTreeNodes(c.items, q);
        return filteredItems.length > 0 ? { ...c, items: filteredItems } : null;
      })
      .filter((c): c is ApiCollection => c !== null);
  }, [collections, projectFilter, treeQuery]);

  const parsedRespJson = useMemo(
    () => (activeTab.resp ? parseJson(activeTab.resp.text) : null),
    [activeTab.resp],
  );

  const editingCollection = editingColId
    ? collections.find((c) => c.id === editingColId) ?? null
    : null;

  const toggleExpand = (id: string) =>
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const activeParamsCount =
    activeTab.draft.queryParams.filter((p) => p.enabled && p.key.trim()).length +
    activeTab.draft.pathParams.filter((p) => p.key.trim()).length;
  const activeHeadersCount = activeTab.draft.headers.filter((h) => h.enabled && h.key.trim()).length;
  const activeExtractionsCount = (activeTab.draft.extractions ?? []).filter(
    (e) => e.enabled && e.variable.trim(),
  ).length;

  return (
    <div
      className={cx(
        'flex min-h-0 flex-1 overflow-hidden bg-surface',
        compact && 'h-[680px] rounded-[14px] border border-gray-200',
      )}
    >
      {/* 左侧栏：集合 / 历史 / 环境 */}
      {sideOpen && (
        <aside className="flex w-[268px] shrink-0 flex-col border-r border-gray-200 bg-gray-50/50">
          <div className="flex items-center gap-1.5 border-b border-gray-200 px-2.5 py-2">
            <Select
              value={projectFilter}
              onChange={(e) => setProjectFilter(e.target.value)}
              className="h-8 flex-1 bg-surface !py-0 pl-2.5 pr-6 text-xs font-semibold"
            >
              <option value="">全部集合 ({collections.length})</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  项目：{p.name}
                </option>
              ))}
            </Select>
            <button
              type="button"
              title="导入 Postman / Swagger / 新建项目"
              onClick={() =>
                setImportModal({
                  source: 'url',
                  target: projectFilter ? 'existing-project' : 'new-project',
                  projectId: projectFilter || undefined,
                })
              }
              className="flex h-8 items-center gap-1 rounded-lg bg-brand-600 px-2.5 text-[11.5px] font-semibold text-white hover:bg-brand-700"
            >
              <Upload size={13} /> 导入
            </button>
            <button
              type="button"
              title="导出 Postman"
              onClick={() => setExportModalColId(collections[0]?.id ?? '')}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-gray-200 bg-surface text-gray-600 hover:bg-gray-100"
            >
              <Download size={14} />
            </button>
          </div>

          <div className="flex items-center gap-1.5 px-2.5 pt-2">
            <Segmented
              value={sideTab}
              onChange={setSideTab}
              className="flex-1"
              options={[
                { value: 'collections', label: <><Layers size={12} /> 集合</> },
                { value: 'history', label: <><History size={12} /> 历史</> },
                { value: 'envs', label: <><Globe size={12} /> 环境</> },
              ]}
            />
          </div>

          {sideTab === 'collections' && (
            <>
              <div className="flex items-center gap-1.5 px-2.5 py-2">
                <div className="relative flex-1">
                  <Search
                    size={13}
                    className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400"
                  />
                  <input
                    value={treeQuery}
                    onChange={(e) => setTreeQuery(e.target.value)}
                    placeholder="过滤接口 / URL"
                    className="h-8 w-full rounded-lg border border-gray-200 bg-surface pl-7 pr-2 text-xs outline-none focus:border-brand-500"
                  />
                </div>
                <button
                  type="button"
                  title="新建空集合"
                  onClick={() => void createCollection()}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-gray-200 bg-surface text-gray-600 hover:bg-gray-100"
                >
                  <FolderPlus size={14} />
                </button>
              </div>

              <div className="min-h-0 flex-1 overflow-auto px-1.5 pb-3">
                {filteredCollections.length === 0 ? (
                  <div className="flex flex-col items-center gap-2.5 px-3 py-10 text-center">
                    <p className="text-xs text-gray-400">
                      {treeQuery.trim() ? '无匹配接口' : '暂无接口集合'}
                    </p>
                    {!treeQuery.trim() && (
                      <div className="flex flex-wrap justify-center gap-1.5">
                        <Button
                          variant="primary"
                          className="h-8 px-2.5 text-xs"
                          onClick={() =>
                            setImportModal({
                              source: 'url',
                              target: projectFilter ? 'existing-project' : 'new-project',
                              projectId: projectFilter || undefined,
                            })
                          }
                        >
                          <Globe size={13} /> Swagger 导入 / 建项
                        </Button>
                        <Button
                          variant="outline"
                          className="h-8 px-2.5 text-xs"
                          onClick={() => void createCollection()}
                        >
                          <Plus size={13} /> 新建集合
                        </Button>
                      </div>
                    )}
                  </div>
                ) : (
                  filteredCollections.map((col) => {
                    const open = expandedIds.has(col.id) || Boolean(treeQuery.trim());
                    const proj = col.projectId ? projects.find((p) => p.id === col.projectId) : null;
                    return (
                      <div key={col.id} className="mb-1">
                        <div className="group flex items-center gap-1 rounded-lg px-1.5 py-1.5 hover:bg-gray-100">
                          <button
                            type="button"
                            onClick={() => toggleExpand(col.id)}
                            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                          >
                            {open ? (
                              <ChevronDown size={14} className="shrink-0 text-gray-400" />
                            ) : (
                              <ChevronRight size={14} className="shrink-0 text-gray-400" />
                            )}
                            <span className="truncate text-xs font-bold text-gray-800">{col.name}</span>
                            {proj && !projectFilter && (
                              <span className="shrink-0 rounded bg-brand-50 px-1 py-px text-[9.5px] font-semibold text-prid">
                                {proj.name}
                              </span>
                            )}
                          </button>
                          <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
                            {col.swaggerSourceUrl && (
                              <button
                                type="button"
                                title="从 Swagger 链接重新同步"
                                onClick={() => void resyncSwaggerCollection(col)}
                                className="rounded p-1 text-gray-400 hover:bg-surface hover:text-brand-600"
                              >
                                <RefreshCw
                                  size={12}
                                  className={syncingColId === col.id ? 'animate-spin text-brand-600' : ''}
                                />
                              </button>
                            )}
                            <button
                              type="button"
                              title="新建请求"
                              onClick={() => void addRequestToTree(col.id)}
                              className="rounded p-1 text-gray-400 hover:bg-surface hover:text-gray-700"
                            >
                              <FilePlus2 size={12} />
                            </button>
                            <button
                              type="button"
                              title="新建目录"
                              onClick={() => void addFolderToTree(col.id)}
                              className="rounded p-1 text-gray-400 hover:bg-surface hover:text-gray-700"
                            >
                              <FolderPlus size={12} />
                            </button>
                            <button
                              type="button"
                              title="集合认证与变量"
                              onClick={() => setEditingColId(col.id)}
                              className="rounded p-1 text-gray-400 hover:bg-surface hover:text-gray-700"
                            >
                              <Settings2 size={12} />
                            </button>
                            <button
                              type="button"
                              title="导出 Postman v2.1"
                              onClick={() =>
                                downloadJson(
                                  `${col.name}.postman_collection.json`,
                                  exportPostmanCollection(col),
                                )
                              }
                              className="rounded p-1 text-gray-400 hover:bg-surface hover:text-gray-700"
                            >
                              <Download size={12} />
                            </button>
                            <button
                              type="button"
                              title="删除集合"
                              onClick={() => void deleteCollection(col)}
                              className="rounded p-1 text-gray-400 hover:bg-rose-50 hover:text-rose-600"
                            >
                              <Trash2 size={12} />
                            </button>
                          </div>
                        </div>

                        {open && (
                          <div className="ml-2 border-l border-gray-200/80 pl-1.5">
                            <TreeNodesView
                              colId={col.id}
                              nodes={col.items}
                              expandedIds={expandedIds}
                              forceExpand={Boolean(treeQuery.trim())}
                              activeRequestId={activeTab.savedRequestId}
                              onToggleExpand={toggleExpand}
                              onSelectRequest={(req) => openRequestInTab(col.id, req)}
                              onAddRequest={(fId) => void addRequestToTree(col.id, fId)}
                              onAddFolder={(fId) => void addFolderToTree(col.id, fId)}
                              onDuplicateRequest={(req) => void duplicateRequestNode(col.id, req)}
                              onRenameNode={(nId, name) => void renameTreeNode(col.id, nId, name)}
                              onDeleteNode={(nId, name) => void deleteTreeNode(col.id, nId, name)}
                            />
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </>
          )}

          {sideTab === 'history' && (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="flex items-center justify-between px-3 py-2">
                <span className="text-[11px] font-semibold text-gray-400">
                  最近 {history.length} 条
                </span>
                {history.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setHistory([]);
                      browser.storage.local.remove(HISTORY_STORAGE_KEY).catch(() => {});
                    }}
                    className="text-[11px] text-rose-600 hover:underline"
                  >
                    清空
                  </button>
                )}
              </div>
              <div className="min-h-0 flex-1 space-y-1 overflow-auto px-2 pb-3">
                {history.length === 0 ? (
                  <p className="py-10 text-center text-xs text-gray-400">暂无请求历史</p>
                ) : (
                  history.map((h) => (
                    <button
                      key={h.id}
                      type="button"
                      onClick={() => {
                        const t = makeScratchTab(h.request);
                        setTabs((prev) => [...prev, t]);
                        setActiveTabId(t.tabId);
                      }}
                      className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left hover:bg-gray-100"
                    >
                      <span
                        className={cx(
                          'w-10 shrink-0 font-mono text-[10px] font-extrabold',
                          METHOD_TEXT_CLASS[h.method],
                        )}
                      >
                        {h.method}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-mono text-[11.5px] text-gray-800">{h.url}</div>
                        <div className="text-[10px] text-gray-400">
                          {h.status ?? '—'} · {h.timeMs ? `${h.timeMs}ms` : ''}
                        </div>
                      </div>
                    </button>
                  ))
                )}
              </div>
            </div>
          )}

          {sideTab === 'envs' && (
            <EnvironmentsSidebarPanel
              environments={environments}
              globals={globals}
              projects={projects}
              onUpdate={onUpdate}
              onSelectEnv={(id) => setActiveEnvKey(`env:${id}`)}
            />
          )}
        </aside>
      )}

      {/* 右侧主工作台 */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* 顶部请求多标签条 + 环境选择器 */}
        <div className="flex h-10 shrink-0 items-center gap-1 border-b border-gray-200 bg-gray-50/70 px-2">
          <button
            type="button"
            title={sideOpen ? '收起侧栏' : '展开侧栏'}
            onClick={() => setSideOpen((s) => !s)}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-gray-500 hover:bg-gray-200/70"
          >
            {sideOpen ? <PanelLeftClose size={15} /> : <PanelLeftOpen size={15} />}
          </button>

          <div className="no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
            {tabs.map((t) => {
              const active = t.tabId === activeTab.tabId;
              return (
                <div
                  key={t.tabId}
                  onClick={() => setActiveTabId(t.tabId)}
                  className={cx(
                    'group flex h-8 max-w-[200px] shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-xs transition',
                    active
                      ? 'border-gray-200 bg-surface font-semibold text-gray-900 shadow-xs'
                      : 'border-transparent text-gray-500 hover:bg-gray-200/50 hover:text-gray-800',
                  )}
                >
                  <span className={cx('font-mono text-[10px] font-extrabold', METHOD_TEXT_CLASS[t.draft.method])}>
                    {t.draft.method}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{t.draft.name || '未命名'}</span>
                  {t.dirty && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" title="未保存修改" />}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeTab(t.tabId);
                    }}
                    className="rounded p-0.5 text-gray-400 opacity-60 hover:bg-gray-200 hover:text-gray-700 group-hover:opacity-100"
                  >
                    <X size={12} />
                  </button>
                </div>
              );
            })}
            <button
              type="button"
              title="新建请求标签页"
              onClick={() => {
                const t = makeScratchTab({
                  url: variableMap.baseUrl ? '{{baseUrl}}/' : '',
                });
                setTabs((prev) => [...prev, t]);
                setActiveTabId(t.tabId);
              }}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-gray-500 hover:bg-gray-200/70"
            >
              <Plus size={15} />
            </button>
          </div>

          {/* 右上角环境切换与变量速览 */}
          <div className="relative flex shrink-0 items-center gap-1">
            <Select
              value={activeEnvKey}
              onChange={(e) => setActiveEnvKey(e.target.value)}
              className="h-7 !w-[196px] bg-surface !py-0 pl-2 pr-6 text-xs font-medium"
            >
              <option value="">无环境</option>
              {environments.length > 0 && (
                <optgroup label="自定义接口环境">
                  {environments.map((env) => (
                    <option key={env.id} value={`env:${env.id}`}>
                      {env.name}
                    </option>
                  ))}
                </optgroup>
              )}
              {derivedProjectEnvs.length > 0 && (
                <optgroup label="项目环境链接 (自动 baseUrl)">
                  {derivedProjectEnvs.map((pe) => (
                    <option key={pe.key} value={pe.key}>
                      {pe.label}
                    </option>
                  ))}
                </optgroup>
              )}
            </Select>
            <button
              type="button"
              title="查看与快速编辑当前生效变量"
              onClick={() => setEnvPopoverOpen((v) => !v)}
              className={cx(
                'flex h-7 items-center gap-1 rounded-md border px-2 font-mono text-[11px] font-bold',
                envPopoverOpen
                  ? 'border-brand-400 bg-brand-50 text-prid'
                  : 'border-gray-200 bg-surface text-gray-600 hover:bg-gray-100',
              )}
            >
              {'{{x}}'}
            </button>

            {envPopoverOpen && (
              <QuickVarPopover
                variableMap={variableMap}
                activeEnvironment={activeEnvironment}
                onClose={() => setEnvPopoverOpen(false)}
                onQuickSet={async (key, val) => {
                  await onUpdate((d) => {
                    const envs = d.apiEnvironments ?? (d.apiEnvironments = []);
                    let target = activeEnvironment
                      ? envs.find((e) => e.id === activeEnvironment.id)
                      : envs[0];
                    if (!target) {
                      target = newApiEnvironment({
                        name: '默认环境',
                        projectId: projectFilter || undefined,
                        variables: [],
                      });
                      envs.push(target);
                      setActiveEnvKey(`env:${target.id}`);
                    }
                    upsertKv(target.variables, key, val);
                    target.updatedAt = Date.now();
                  });
                }}
              />
            )}
          </div>
        </div>

        {/* 请求地址栏 */}
        <div className="border-b border-gray-200 px-4 py-2.5">
          <div className="mb-2 flex items-center gap-2">
            <input
              value={activeTab.draft.name}
              onChange={(e) => patchDraft((d) => void (d.name = e.target.value))}
              placeholder="接口名称"
              className="min-w-0 flex-1 bg-transparent text-xs font-bold text-gray-800 outline-none focus:underline"
            />
            {savedContext?.collection && (
              <span className="rounded bg-gray-100 px-2 py-0.5 text-[10.5px] font-medium text-gray-500">
                {savedContext.collection.name}
                {savedContext.folderPath.length > 0
                  ? ` / ${savedContext.folderPath.map((f) => f.name).join(' / ')}`
                  : ''}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <select
              value={activeTab.draft.method}
              onChange={(e) => patchDraft((d) => void (d.method = e.target.value as HttpMethod))}
              className={cx(
                'h-9 rounded-lg border px-2.5 font-mono text-xs font-extrabold outline-none',
                METHOD_BADGE_CLASS[activeTab.draft.method],
              )}
            >
              {HTTP_METHODS.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>

            <input
              value={activeTab.draft.url}
              onChange={(e) => handleUrlInput(e.target.value)}
              placeholder="{{baseUrl}}/api/v1/users 或直接粘贴 curl 命令"
              className="h-9 min-w-0 flex-1 rounded-lg border border-gray-300 bg-gray-50/70 px-3 font-mono text-xs text-gray-900 outline-none focus:border-brand-500 focus:bg-surface"
            />

            <Button
              variant={activeTab.busy ? 'danger' : 'primary'}
              className="h-9 shrink-0 px-4 text-xs font-bold"
              onClick={() => void sendCurrentRequest()}
            >
              {activeTab.busy ? (
                <>
                  <Square size={13} /> 取消
                </>
              ) : (
                <>
                  <Play size={13} /> 发送
                </>
              )}
            </Button>

            <Button
              variant="outline"
              className="h-9 shrink-0 px-3 text-xs"
              onClick={() => void saveCurrentRequest()}
              title="保存请求 (Ctrl+S)"
            >
              <Save size={14} /> 保存
            </Button>

            <button
              type="button"
              title="复制为 cURL"
              onClick={() =>
                onCopy(
                  toCurlCommand(
                    activeTab.draft,
                    variableMap,
                    savedContext?.folderPath ?? [],
                    savedContext?.collection ?? null,
                  ),
                  'cURL 命令',
                )
              }
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-gray-200 bg-surface text-gray-600 hover:bg-gray-50"
            >
              <Terminal size={14} />
            </button>
          </div>

          {activeTab.draft.url.includes('{{') && (
            <div className="mt-1.5 flex items-center gap-2 truncate font-mono text-[11px]">
              <span className="truncate text-gray-400">{previewFinalUrl}</span>
              {unresolvedVars.length > 0 && (
                <span className="shrink-0 rounded bg-amber-50 px-1.5 py-px text-[10px] font-semibold text-amber-700">
                  未定义: {unresolvedVars.join(', ')}
                </span>
              )}
            </div>
          )}
        </div>

        {/* 上下双栏：请求配置 + 响应面板 */}
        <div className="grid min-h-0 flex-1 grid-rows-[minmax(210px,1fr)_minmax(210px,1.08fr)] divide-y divide-gray-200 overflow-hidden">
          {/* 请求配置区 */}
          <div className="flex min-h-0 flex-col overflow-hidden">
            <div className="flex shrink-0 items-center gap-1 border-b border-gray-100 px-4 py-1.5">
              {(
                [
                  ['params', 'Params', activeParamsCount],
                  ['auth', 'Auth', effectiveAuth.type !== 'none' ? 1 : 0],
                  ['headers', 'Headers', activeHeadersCount],
                  ['body', 'Body', activeTab.draft.body.mode !== 'none' ? 1 : 0],
                  ['extract', '提取变量', activeExtractionsCount],
                ] as const
              ).map(([key, label, badge]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setReqSection(key)}
                  className={cx(
                    'flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-semibold transition',
                    reqSection === key
                      ? 'bg-brand-50 text-prid'
                      : 'text-gray-500 hover:bg-gray-100 hover:text-gray-800',
                  )}
                >
                  {label}
                  {badge > 0 && (
                    <span className="rounded-full bg-brand-600/15 px-1.5 text-[10px] font-bold text-prid">
                      {badge}
                    </span>
                  )}
                </button>
              ))}
            </div>

            <div className="min-h-0 flex-1 overflow-auto px-4 py-3">
              {reqSection === 'params' && (
                <div className="space-y-4">
                  <div>
                    <div className="mb-1.5 flex items-center justify-between">
                      <span className="text-[11.5px] font-bold text-gray-600">Query 参数</span>
                      <button
                        type="button"
                        onClick={() => updateQueryParams([...activeTab.draft.queryParams, newApiKv()])}
                        className="flex items-center gap-1 text-xs font-semibold text-brand-600 hover:underline"
                      >
                        <Plus size={13} /> 添加
                      </button>
                    </div>
                    <KvEditorTable
                      rows={activeTab.draft.queryParams}
                      keyPlaceholder="参数名"
                      valPlaceholder="参数值，支持 {{var}}"
                      onChange={updateQueryParams}
                    />
                  </div>

                  {activeTab.draft.pathParams.length > 0 && (
                    <div>
                      <div className="mb-1.5 text-[11.5px] font-bold text-gray-600">
                        Path 路径变量
                      </div>
                      <KvEditorTable
                        rows={activeTab.draft.pathParams}
                        keyPlaceholder="路径变量"
                        valPlaceholder="替换值"
                        lockKey
                        onChange={(rows) => patchDraft((d) => void (d.pathParams = rows))}
                      />
                    </div>
                  )}
                </div>
              )}

              {reqSection === 'auth' && (
                <AuthSectionEditor
                  auth={activeTab.draft.auth}
                  effectiveAuth={effectiveAuth}
                  hasParent={Boolean(savedContext?.collection)}
                  onChange={(auth) => patchDraft((d) => void (d.auth = auth))}
                />
              )}

              {reqSection === 'headers' && (
                <div className="space-y-3">
                  <datalist id="pem-wb-hdrs">
                    {HEADER_NAMES.map((n) => (
                      <option key={n} value={n} />
                    ))}
                  </datalist>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap gap-1.5">
                      {HEADER_PRESETS.map((p) => (
                        <button
                          key={p.label}
                          type="button"
                          onClick={() =>
                            patchDraft((d) => {
                              const hit = d.headers.find(
                                (h) => h.key.toLowerCase() === p.key.toLowerCase(),
                              );
                              if (hit) {
                                hit.value = p.value;
                                hit.enabled = true;
                              } else {
                                d.headers.push(newApiKv({ key: p.key, value: p.value }));
                              }
                            })
                          }
                          className="rounded-full border border-gray-200 bg-gray-50 px-2.5 py-0.5 text-[11px] font-medium text-gray-600 hover:border-brand-300 hover:bg-brand-50 hover:text-prid"
                        >
                          + {p.label}
                        </button>
                      ))}
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          if (!headersBulkMode) {
                            setHeadersBulkText(
                              activeTab.draft.headers
                                .filter((h) => h.key.trim())
                                .map((h) => `${h.enabled ? '' : '// '}${h.key}: ${h.value}`)
                                .join('\n'),
                            );
                            setHeadersBulkMode(true);
                          } else {
                            const parsed = parseBulkHeaders(headersBulkText);
                            patchDraft((d) => void (d.headers = parsed));
                            setHeadersBulkMode(false);
                          }
                        }}
                        className="text-xs font-semibold text-brand-600 hover:underline"
                      >
                        {headersBulkMode ? '应用键值表' : '批量文本编辑'}
                      </button>
                      {!headersBulkMode && (
                        <button
                          type="button"
                          onClick={() =>
                            patchDraft((d) => void d.headers.push(newApiKv()))
                          }
                          className="flex items-center gap-1 text-xs font-semibold text-brand-600 hover:underline"
                        >
                          <Plus size={13} /> 添加
                        </button>
                      )}
                    </div>
                  </div>

                  {headersBulkMode ? (
                    <textarea
                      value={headersBulkText}
                      onChange={(e) => setHeadersBulkText(e.target.value)}
                      rows={5}
                      placeholder={'Authorization: Bearer {{token}}\nContent-Type: application/json'}
                      className="w-full rounded-lg border border-gray-300 bg-gray-50 p-2.5 font-mono text-xs outline-none focus:border-brand-500 focus:bg-surface"
                    />
                  ) : (
                    <KvEditorTable
                      rows={activeTab.draft.headers}
                      keyListId="pem-wb-hdrs"
                      keyPlaceholder="Header 名"
                      valPlaceholder="Header 值，支持 {{var}}"
                      onChange={(rows) => patchDraft((d) => void (d.headers = rows))}
                    />
                  )}

                  <div className="flex flex-wrap items-center gap-4 border-t border-gray-100 pt-2.5 text-xs text-gray-600">
                    <label className="flex items-center gap-2">
                      <Toggle
                        checked={activeTab.draft.sendCookies === true}
                        onChange={(v) => patchDraft((d) => void (d.sendCookies = v))}
                      />
                      携带浏览器当前登录 Cookie
                    </label>
                    <div className="flex min-w-[240px] flex-1 items-center gap-2">
                      <span className="shrink-0 text-gray-500">User-Agent</span>
                      <Input
                        value={activeTab.draft.customUserAgent ?? ''}
                        onChange={(e) =>
                          patchDraft((d) => void (d.customUserAgent = e.target.value || undefined))
                        }
                        placeholder="默认使用当前浏览器 UA"
                        className="h-7 py-0 font-mono text-[11px]"
                      />
                    </div>
                  </div>
                </div>
              )}

              {reqSection === 'body' && (
                <BodySectionEditor
                  tabId={activeTab.tabId}
                  body={activeTab.draft.body}
                  filesRef={filesRef}
                  onChange={(body) => patchDraft((d) => void (d.body = body))}
                />
              )}

              {reqSection === 'extract' && (
                <ExtractionsEditor
                  extractions={activeTab.draft.extractions ?? []}
                  onChange={(next) => patchDraft((d) => void (d.extractions = next))}
                />
              )}
            </div>
          </div>

          {/* 响应面板 */}
          <div className="flex min-h-0 flex-col overflow-hidden bg-gray-50/40">
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-gray-200 bg-surface px-4 py-1.5">
              <span className="text-xs font-bold text-gray-700">响应</span>
              {activeTab.resp && (
                <>
                  <span
                    className={cx(
                      'rounded-full px-2.5 py-0.5 font-mono text-[11px] font-bold',
                      activeTab.resp.ok
                        ? 'bg-emerald-50 text-emerald-700'
                        : 'bg-rose-50 text-rose-700',
                    )}
                  >
                    {activeTab.resp.status} {activeTab.resp.statusText}
                  </span>
                  <span className="font-mono text-[11px] text-gray-500">
                    {activeTab.resp.timeMs} ms
                  </span>
                  <span className="font-mono text-[11px] text-gray-500">
                    {formatBytes(activeTab.resp.sizeBytes)}
                  </span>
                  {activeTab.resp.extractedVars && (
                    <span className="rounded bg-brand-50 px-2 py-0.5 text-[10.5px] font-semibold text-prid">
                      已提取 {activeTab.resp.extractedVars.map((v) => `{{${v.variable}}}`).join(', ')}
                    </span>
                  )}
                </>
              )}

              <div className="ml-auto flex items-center gap-1.5">
                <Segmented
                  value={respSection}
                  onChange={setRespSection}
                  options={[
                    { value: 'pretty', label: '格式化' },
                    { value: 'raw', label: '原始' },
                    ...(activeTab.resp?.imageDataUrl ||
                    activeTab.resp?.contentType.includes('html')
                      ? [{ value: 'preview' as const, label: '预览' }]
                      : []),
                    {
                      value: 'headers',
                      label: `Headers${activeTab.resp ? ` (${activeTab.resp.headers.length})` : ''}`,
                    },
                    { value: 'curl', label: 'cURL' },
                  ]}
                />
                {activeTab.resp && (
                  <button
                    type="button"
                    title="复制响应内容"
                    onClick={() => onCopy(activeTab.resp!.text, '响应内容')}
                    className="flex h-7 items-center gap-1 rounded-md border border-gray-200 bg-surface px-2 text-[11px] font-semibold text-gray-600 hover:bg-gray-50"
                  >
                    <Copy size={12} /> 复制
                  </button>
                )}
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-auto p-4">
              {activeTab.err && (
                <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-800">
                  {activeTab.err}
                </div>
              )}

              {!activeTab.err && !activeTab.resp && respSection !== 'curl' && (
                <div className="flex h-full items-center justify-center text-xs text-gray-400">
                  {activeTab.busy ? '正在请求目标接口…' : '发送请求后在此查看响应详情'}
                </div>
              )}

              {respSection === 'curl' && (
                <pre className="overflow-auto rounded-xl bg-[#1a1d23] p-3.5 font-mono text-xs leading-relaxed text-[#e6e8ee]">
                  {toCurlCommand(
                    activeTab.draft,
                    variableMap,
                    savedContext?.folderPath ?? [],
                    savedContext?.collection ?? null,
                  )}
                </pre>
              )}

              {activeTab.resp && respSection === 'pretty' && (
                parsedRespJson?.ok ? (
                  <JsonTreeView value={parsedRespJson.value} onCopy={onCopy} />
                ) : activeTab.resp.imageDataUrl ? (
                  <div className="flex justify-center rounded-xl border border-gray-200 bg-surface p-4">
                    <img
                      src={activeTab.resp.imageDataUrl}
                      alt="Response preview"
                      className="max-h-[320px] object-contain"
                    />
                  </div>
                ) : (
                  <pre className="overflow-auto rounded-xl bg-[#1a1d23] p-3.5 font-mono text-xs leading-relaxed text-[#e6e8ee]">
                    {activeTab.resp.text.slice(0, 300_000)}
                  </pre>
                )
              )}

              {activeTab.resp && respSection === 'raw' && (
                <pre className="overflow-auto rounded-xl bg-[#1a1d23] p-3.5 font-mono text-xs leading-relaxed text-[#e6e8ee]">
                  {activeTab.resp.text.slice(0, 300_000)}
                </pre>
              )}

              {activeTab.resp && respSection === 'preview' && (
                activeTab.resp.imageDataUrl ? (
                  <div className="flex justify-center rounded-xl border border-gray-200 bg-surface p-4">
                    <img
                      src={activeTab.resp.imageDataUrl}
                      alt="Response preview"
                      className="max-h-[340px] object-contain"
                    />
                  </div>
                ) : (
                  <iframe
                    title="HTML Preview"
                    sandbox=""
                    srcDoc={activeTab.resp.text}
                    className="h-full min-h-[240px] w-full rounded-xl border border-gray-200 bg-white"
                  />
                )
              )}

              {activeTab.resp && respSection === 'headers' && (
                <div className="rounded-xl border border-gray-200 bg-surface p-3 font-mono text-xs">
                  {activeTab.resp.headers.map(([k, v], i) => (
                    <div
                      key={`${k}-${i}`}
                      className="grid grid-cols-[180px_1fr] gap-2 border-b border-gray-100 py-1.5 last:border-b-0"
                    >
                      <span className="truncate font-semibold text-gray-700">{k}</span>
                      <span className="break-all text-gray-600">{v}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* 弹窗集合 */}
      {importModal && (
        <ApiImportModal
          projects={projects}
          collections={collections}
          defaultSource={importModal.source}
          defaultTarget={importModal.target}
          defaultProjectId={importModal.projectId || projectFilter || undefined}
          initialSwaggerUrl={importModal.swaggerUrl}
          networkEnabled={networkEnabled}
          onEnableNetwork={onEnableNetwork}
          onClose={() => setImportModal(null)}
          onCommit={handleImportCommit}
        />
      )}

      {exportModalColId !== null && (
        <ApiExportModal
          collections={collections}
          environments={environments}
          defaultCollectionId={exportModalColId || undefined}
          onClose={() => setExportModalColId(null)}
          onExportCollection={(col) => {
            downloadJson(`${col.name}.postman_collection.json`, exportPostmanCollection(col));
            notify(`已导出 ${col.name}.postman_collection.json`);
          }}
          onExportEnvironment={(env) => {
            downloadJson(`${env.name}.postman_environment.json`, exportPostmanEnvironment(env));
            notify(`已导出 ${env.name}.postman_environment.json`);
          }}
        />
      )}

      {editingCollection && (
        <CollectionSettingsModal
          collection={editingCollection}
          projects={projects}
          onClose={() => setEditingColId(null)}
          onSave={(patch) =>
            void onUpdate((d) => {
              const target = (d.apiCollections ?? []).find((c) => c.id === editingCollection.id);
              if (target) Object.assign(target, patch);
            })
          }
        />
      )}

      {saveAsModalOpen && (
        <SaveRequestModal
          request={activeTab.draft}
          collections={collections}
          defaultProjectId={projectFilter || undefined}
          onClose={() => setSaveAsModalOpen(false)}
          onSave={async ({ collectionId, newCollectionName, folderId, requestName }) => {
            const savedCopy = structuredClone(activeTab.draft);
            savedCopy.name = requestName.trim() || savedCopy.name;
            savedCopy.updatedAt = Date.now();
            let finalColId = collectionId;

            await onUpdate((d) => {
              const cols = d.apiCollections ?? (d.apiCollections = []);
              let col = cols.find((c) => c.id === collectionId);
              if (!col) {
                col = newApiCollection({
                  name: newCollectionName?.trim() || '默认集合',
                  projectId: projectFilter || undefined,
                });
                cols.push(col);
                finalColId = col.id;
              }
              if (folderId) {
                const folder = findFolderInTree(col.items, folderId);
                if (folder) folder.items.push(savedCopy);
                else col.items.push(savedCopy);
              } else {
                col.items.push(savedCopy);
              }
              col.updatedAt = Date.now();
            });

            setExpandedIds((prev) => new Set([...prev, finalColId, ...(folderId ? [folderId] : [])]));
            setTabs((prev) =>
              prev.map((t) =>
                t.tabId === activeTab.tabId
                  ? {
                      ...t,
                      draft: savedCopy,
                      savedRequestId: savedCopy.id,
                      collectionId: finalColId,
                      dirty: false,
                    }
                  : t,
              ),
            );
            setSaveAsModalOpen(false);
            notify('已保存到集合');
          }}
        />
      )}
    </div>
  );
}

// ============================ 子组件 ============================

function TreeNodesView({
  colId,
  nodes,
  expandedIds,
  forceExpand,
  activeRequestId,
  onToggleExpand,
  onSelectRequest,
  onAddRequest,
  onAddFolder,
  onDuplicateRequest,
  onRenameNode,
  onDeleteNode,
}: {
  colId: string;
  nodes: ApiTreeNode[];
  expandedIds: Set<string>;
  forceExpand: boolean;
  activeRequestId?: string;
  onToggleExpand: (id: string) => void;
  onSelectRequest: (req: ApiRequestItem) => void;
  onAddRequest: (folderId: string) => void;
  onAddFolder: (folderId: string) => void;
  onDuplicateRequest: (req: ApiRequestItem) => void;
  onRenameNode: (id: string, curName: string) => void;
  onDeleteNode: (id: string, curName: string) => void;
}) {
  return (
    <div className="space-y-0.5">
      {nodes.map((node) => {
        if (node.kind === 'folder') {
          const open = forceExpand || expandedIds.has(node.id);
          return (
            <div key={node.id}>
              <div className="group flex items-center gap-1 rounded-md px-1.5 py-1 hover:bg-gray-100">
                <button
                  type="button"
                  onClick={() => onToggleExpand(node.id)}
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs text-gray-700"
                >
                  {open ? (
                    <FolderOpen size={13} className="shrink-0 text-amber-500" />
                  ) : (
                    <Folder size={13} className="shrink-0 text-amber-500" />
                  )}
                  <span className="truncate font-medium">{node.name}</span>
                  <span className="text-[10px] text-gray-400">({node.items.length})</span>
                </button>
                <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
                  <button
                    type="button"
                    title="新建请求"
                    onClick={() => onAddRequest(node.id)}
                    className="rounded p-0.5 text-gray-400 hover:text-gray-700"
                  >
                    <Plus size={12} />
                  </button>
                  <button
                    type="button"
                    title="新建子目录"
                    onClick={() => onAddFolder(node.id)}
                    className="rounded p-0.5 text-gray-400 hover:text-gray-700"
                  >
                    <FolderPlus size={11} />
                  </button>
                  <button
                    type="button"
                    title="重命名"
                    onClick={() => onRenameNode(node.id, node.name)}
                    className="rounded p-0.5 text-gray-400 hover:text-gray-700"
                  >
                    <MoreHorizontal size={12} />
                  </button>
                  <button
                    type="button"
                    title="删除"
                    onClick={() => onDeleteNode(node.id, node.name)}
                    className="rounded p-0.5 text-gray-400 hover:text-rose-600"
                  >
                    <Trash2 size={11} />
                  </button>
                </div>
              </div>
              {open && (
                <div className="ml-2.5 border-l border-gray-200/70 pl-1.5">
                  <TreeNodesView
                    colId={colId}
                    nodes={node.items}
                    expandedIds={expandedIds}
                    forceExpand={forceExpand}
                    activeRequestId={activeRequestId}
                    onToggleExpand={onToggleExpand}
                    onSelectRequest={onSelectRequest}
                    onAddRequest={onAddRequest}
                    onAddFolder={onAddFolder}
                    onDuplicateRequest={onDuplicateRequest}
                    onRenameNode={onRenameNode}
                    onDeleteNode={onDeleteNode}
                  />
                </div>
              )}
            </div>
          );
        }

        const active = activeRequestId === node.id;
        return (
          <div
            key={node.id}
            className={cx(
              'group flex items-center gap-1 rounded-md px-1.5 py-1 text-xs',
              active ? 'bg-pribg font-semibold text-prid' : 'text-gray-700 hover:bg-gray-100',
            )}
          >
            <button
              type="button"
              onClick={() => onSelectRequest(node)}
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
            >
              <span
                className={cx(
                  'w-9 shrink-0 font-mono text-[9.5px] font-extrabold',
                  METHOD_TEXT_CLASS[node.method],
                )}
              >
                {node.method}
              </span>
              <span className="truncate">{node.name}</span>
            </button>
            <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
              <button
                type="button"
                title="复制副本"
                onClick={() => onDuplicateRequest(node)}
                className="rounded p-0.5 text-gray-400 hover:text-gray-700"
              >
                <Copy size={11} />
              </button>
              <button
                type="button"
                title="删除请求"
                onClick={() => onDeleteNode(node.id, node.name)}
                className="rounded p-0.5 text-gray-400 hover:text-rose-600"
              >
                <Trash2 size={11} />
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function KvEditorTable({
  rows,
  keyPlaceholder,
  valPlaceholder,
  keyListId,
  lockKey,
  allowFile,
  tabId,
  filesRef,
  onChange,
}: {
  rows: ApiKeyValue[];
  keyPlaceholder: string;
  valPlaceholder: string;
  keyListId?: string;
  lockKey?: boolean;
  allowFile?: boolean;
  tabId?: string;
  filesRef?: React.MutableRefObject<Record<string, File | undefined>>;
  onChange: (next: ApiKeyValue[]) => void;
}) {
  const displayRows = rows.length > 0 ? rows : [newApiKv({ enabled: true })];

  const updateRow = (id: string, patch: Partial<ApiKeyValue>) => {
    const exists = rows.some((r) => r.id === id);
    const base = exists ? rows : displayRows;
    onChange(base.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  };

  const removeRow = (id: string) => {
    if (tabId && filesRef) delete filesRef.current[`${tabId}:${id}`];
    onChange(rows.filter((r) => r.id !== id));
  };

  return (
    <div className="space-y-1.5">
      {displayRows.map((row) => {
        const isFile = allowFile && row.fieldType === 'file';
        const pickedFile = tabId && filesRef ? filesRef.current[`${tabId}:${row.id}`] : undefined;
        return (
          <div key={row.id} className="flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={row.enabled}
              disabled={lockKey}
              onChange={(e) => updateRow(row.id, { enabled: e.target.checked })}
              className="shrink-0"
            />
            <input
              value={row.key}
              readOnly={lockKey}
              list={keyListId}
              onChange={(e) => updateRow(row.id, { key: e.target.value })}
              placeholder={keyPlaceholder}
              className={cx(
                'h-8 w-[34%] min-w-0 rounded-lg border border-gray-200 bg-surface px-2.5 font-mono text-xs outline-none focus:border-brand-500',
                lockKey && 'bg-gray-50 text-gray-500',
              )}
            />
            {allowFile && (
              <select
                value={row.fieldType ?? 'text'}
                onChange={(e) =>
                  updateRow(row.id, { fieldType: e.target.value as 'text' | 'file', value: '' })
                }
                className="h-8 rounded-lg border border-gray-200 bg-surface px-1.5 text-[11px] text-gray-600 outline-none"
              >
                <option value="text">Text</option>
                <option value="file">File</option>
              </select>
            )}
            {isFile ? (
              <label className="flex h-8 min-w-0 flex-1 cursor-pointer items-center rounded-lg border border-dashed border-gray-300 bg-gray-50 px-2.5 text-xs text-gray-600 hover:border-brand-400">
                <span className="truncate">
                  {pickedFile ? pickedFile.name : row.value || '选择上传文件…'}
                </span>
                <input
                  type="file"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (tabId && filesRef) filesRef.current[`${tabId}:${row.id}`] = f;
                    updateRow(row.id, { value: f?.name ?? '' });
                  }}
                />
              </label>
            ) : (
              <input
                value={row.value}
                onChange={(e) => updateRow(row.id, { value: e.target.value })}
                placeholder={valPlaceholder}
                className="h-8 min-w-0 flex-1 rounded-lg border border-gray-200 bg-surface px-2.5 font-mono text-xs outline-none focus:border-brand-500"
              />
            )}
            <input
              value={row.description ?? ''}
              onChange={(e) => updateRow(row.id, { description: e.target.value || undefined })}
              placeholder="说明"
              className="hidden h-8 w-[22%] min-w-0 rounded-lg border border-gray-200 bg-surface px-2 text-xs text-gray-500 outline-none focus:border-brand-500 xl:block"
            />
            {!lockKey && (
              <button
                type="button"
                onClick={() => removeRow(row.id)}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-gray-400 hover:bg-rose-50 hover:text-rose-600"
              >
                <Trash2 size={13} />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

function AuthSectionEditor({
  auth,
  effectiveAuth,
  hasParent,
  onChange,
}: {
  auth: ApiAuth;
  effectiveAuth: ApiAuth;
  hasParent: boolean;
  onChange: (next: ApiAuth) => void;
}) {
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented
          value={auth.type}
          onChange={(t) => {
            if (t === 'inherit') onChange({ type: 'inherit' });
            else if (t === 'none') onChange({ type: 'none' });
            else if (t === 'bearer') onChange({ type: 'bearer', token: '{{token}}' });
            else if (t === 'basic') onChange({ type: 'basic', username: '', password: '' });
            else onChange({ type: 'apikey', key: 'X-Api-Key', value: '{{apiKey}}', in: 'header' });
          }}
          options={[
            ...(hasParent ? [{ value: 'inherit' as const, label: '继承集合' }] : []),
            { value: 'none', label: '无认证' },
            { value: 'bearer', label: 'Bearer Token' },
            { value: 'basic', label: 'Basic Auth' },
            { value: 'apikey', label: 'API Key' },
          ]}
        />
        {auth.type === 'inherit' && (
          <span className="text-xs text-gray-500">
            当前生效：
            <b className="ml-1 text-gray-700">
              {effectiveAuth.type === 'none' ? '无认证' : effectiveAuth.type.toUpperCase()}
            </b>
          </span>
        )}
      </div>

      {auth.type === 'bearer' && (
        <Input
          value={auth.token}
          onChange={(e) => onChange({ type: 'bearer', token: e.target.value })}
          placeholder="Bearer Token，支持 {{token}}"
          className="max-w-lg font-mono text-xs"
        />
      )}

      {auth.type === 'basic' && (
        <div className="grid max-w-lg grid-cols-2 gap-2">
          <Input
            value={auth.username}
            onChange={(e) => onChange({ ...auth, username: e.target.value })}
            placeholder="用户名"
            className="font-mono text-xs"
          />
          <Input
            type="password"
            value={auth.password}
            onChange={(e) => onChange({ ...auth, password: e.target.value })}
            placeholder="密码"
            className="font-mono text-xs"
          />
        </div>
      )}

      {auth.type === 'apikey' && (
        <div className="grid max-w-xl grid-cols-[1fr_1fr_110px] gap-2">
          <Input
            value={auth.key}
            onChange={(e) => onChange({ ...auth, key: e.target.value })}
            placeholder="字段名，如 X-Api-Key"
            className="font-mono text-xs"
          />
          <Input
            value={auth.value}
            onChange={(e) => onChange({ ...auth, value: e.target.value })}
            placeholder="字段值，支持 {{apiKey}}"
            className="font-mono text-xs"
          />
          <Select
            value={auth.in}
            onChange={(e) => onChange({ ...auth, in: e.target.value as 'header' | 'query' })}
            className="text-xs"
          >
            <option value="header">Header</option>
            <option value="query">Query</option>
          </Select>
        </div>
      )}
    </div>
  );
}

function BodySectionEditor({
  tabId,
  body,
  filesRef,
  onChange,
}: {
  tabId: string;
  body: ApiRequestItem['body'];
  filesRef: React.MutableRefObject<Record<string, File | undefined>>;
  onChange: (next: ApiRequestItem['body']) => void;
}) {
  const [jsonErr, setJsonErr] = useState('');

  const switchMode = (mode: ApiBodyMode) => {
    setJsonErr('');
    if (mode === 'none') onChange({ mode: 'none' });
    else if (mode === 'json')
      onChange({ mode: 'json', raw: body.raw ?? '{\n  \n}', rawLanguage: 'json' });
    else if (mode === 'raw')
      onChange({ mode: 'raw', raw: body.raw ?? '', rawLanguage: body.rawLanguage ?? 'text' });
    else if (mode === 'urlencoded')
      onChange({ mode: 'urlencoded', urlencoded: body.urlencoded ?? [newApiKv()] });
    else if (mode === 'form-data')
      onChange({ mode: 'form-data', formData: body.formData ?? [newApiKv()] });
  };

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segmented
          value={body.mode}
          onChange={switchMode}
          options={[
            { value: 'none', label: 'none' },
            { value: 'json', label: 'JSON' },
            { value: 'form-data', label: 'form-data' },
            { value: 'urlencoded', label: 'x-www-form-urlencoded' },
            { value: 'raw', label: 'raw' },
          ]}
        />

        {body.mode === 'json' && (
          <div className="flex items-center gap-2">
            {jsonErr && <span className="text-[11px] text-rose-600">{jsonErr}</span>}
            <button
              type="button"
              onClick={() => {
                try {
                  const parsed = JSON.parse(body.raw || '{}');
                  onChange({ ...body, raw: JSON.stringify(parsed, null, 2) });
                  setJsonErr('');
                } catch (e) {
                  setJsonErr(e instanceof Error ? e.message : 'JSON 语法有误');
                }
              }}
              className="flex items-center gap-1 text-xs font-semibold text-brand-600 hover:underline"
            >
              <Braces size={13} /> 美化
            </button>
          </div>
        )}

        {body.mode === 'raw' && (
          <Select
            value={body.rawLanguage ?? 'text'}
            onChange={(e) => onChange({ ...body, rawLanguage: e.target.value as ApiRawLanguage })}
            className="h-7 !w-28 !py-0 text-xs"
          >
            <option value="text">Text</option>
            <option value="xml">XML</option>
            <option value="html">HTML</option>
            <option value="javascript">JavaScript</option>
          </Select>
        )}

        {(body.mode === 'urlencoded' || body.mode === 'form-data') && (
          <button
            type="button"
            onClick={() => {
              if (body.mode === 'urlencoded') {
                onChange({ ...body, urlencoded: [...(body.urlencoded ?? []), newApiKv()] });
              } else {
                onChange({ ...body, formData: [...(body.formData ?? []), newApiKv()] });
              }
            }}
            className="flex items-center gap-1 text-xs font-semibold text-brand-600 hover:underline"
          >
            <Plus size={13} /> 添加字段
          </button>
        )}
      </div>

      {(body.mode === 'json' || body.mode === 'raw') && (
        <textarea
          value={body.raw ?? ''}
          onChange={(e) => {
            setJsonErr('');
            onChange({ ...body, raw: e.target.value });
          }}
          rows={6}
          placeholder={body.mode === 'json' ? '{\n  "key": "{{value}}"\n}' : '原始请求体文本'}
          className="w-full rounded-xl border border-gray-200 bg-gray-50 p-3 font-mono text-xs leading-relaxed outline-none focus:border-brand-500 focus:bg-surface"
        />
      )}

      {body.mode === 'urlencoded' && (
        <KvEditorTable
          rows={body.urlencoded ?? []}
          keyPlaceholder="字段名"
          valPlaceholder="字段值"
          onChange={(rows) => onChange({ ...body, urlencoded: rows })}
        />
      )}

      {body.mode === 'form-data' && (
        <KvEditorTable
          rows={body.formData ?? []}
          keyPlaceholder="表单字段名"
          valPlaceholder="字段值"
          allowFile
          tabId={tabId}
          filesRef={filesRef}
          onChange={(rows) => onChange({ ...body, formData: rows })}
        />
      )}
    </div>
  );
}

function ExtractionsEditor({
  extractions,
  onChange,
}: {
  extractions: ApiVarExtraction[];
  onChange: (next: ApiVarExtraction[]) => void;
}) {
  const addRule = (path = '', variable = '') =>
    onChange([
      ...extractions,
      {
        id: apiUid(),
        source: 'body',
        path,
        variable,
        target: 'env',
        enabled: true,
      },
    ]);

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            onClick={() => addRule('data.token', 'token')}
            className="rounded-full border border-gray-200 bg-gray-50 px-2.5 py-0.5 text-[11px] font-medium text-gray-600 hover:border-brand-300 hover:bg-brand-50 hover:text-prid"
          >
            + data.token → {'{{token}}'}
          </button>
          <button
            type="button"
            onClick={() => addRule('data.access_token', 'token')}
            className="rounded-full border border-gray-200 bg-gray-50 px-2.5 py-0.5 text-[11px] font-medium text-gray-600 hover:border-brand-300 hover:bg-brand-50 hover:text-prid"
          >
            + data.access_token → {'{{token}}'}
          </button>
        </div>
        <button
          type="button"
          onClick={() => addRule()}
          className="flex items-center gap-1 text-xs font-semibold text-brand-600 hover:underline"
        >
          <Plus size={13} /> 添加提取规则
        </button>
      </div>

      {extractions.length === 0 ? (
        <p className="py-4 text-center text-xs text-gray-400">
          请求成功后自动从响应 JSON 或响应头提取字段写入环境变量（如登录自动刷新 {'{{token}}'}）
        </p>
      ) : (
        <div className="space-y-1.5">
          {extractions.map((ex) => (
            <div key={ex.id} className="flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={ex.enabled}
                onChange={(e) =>
                  onChange(
                    extractions.map((r) => (r.id === ex.id ? { ...r, enabled: e.target.checked } : r)),
                  )
                }
              />
              <select
                value={ex.source}
                onChange={(e) =>
                  onChange(
                    extractions.map((r) =>
                      r.id === ex.id ? { ...r, source: e.target.value as 'body' | 'header' } : r,
                    ),
                  )
                }
                className="h-8 rounded-lg border border-gray-200 bg-surface px-2 text-xs outline-none"
              >
                <option value="body">响应 JSON</option>
                <option value="header">响应 Header</option>
              </select>
              <input
                value={ex.path}
                onChange={(e) =>
                  onChange(
                    extractions.map((r) => (r.id === ex.id ? { ...r, path: e.target.value } : r)),
                  )
                }
                placeholder={ex.source === 'body' ? '路径，如 data.token' : 'Header 名'}
                className="h-8 flex-1 rounded-lg border border-gray-200 bg-surface px-2.5 font-mono text-xs outline-none focus:border-brand-500"
              />
              <span className="text-xs text-gray-400">→</span>
              <input
                value={ex.variable}
                onChange={(e) =>
                  onChange(
                    extractions.map((r) => (r.id === ex.id ? { ...r, variable: e.target.value } : r)),
                  )
                }
                placeholder="变量名，如 token"
                className="h-8 w-[28%] rounded-lg border border-gray-200 bg-surface px-2.5 font-mono text-xs outline-none focus:border-brand-500"
              />
              <select
                value={ex.target}
                onChange={(e) =>
                  onChange(
                    extractions.map((r) =>
                      r.id === ex.id ? { ...r, target: e.target.value as 'env' | 'collection' } : r,
                    ),
                  )
                }
                className="h-8 rounded-lg border border-gray-200 bg-surface px-2 text-xs outline-none"
              >
                <option value="env">当前环境</option>
                <option value="collection">所属集合</option>
              </select>
              <button
                type="button"
                onClick={() => onChange(extractions.filter((r) => r.id !== ex.id))}
                className="flex h-8 w-8 items-center justify-center rounded-lg text-gray-400 hover:bg-rose-50 hover:text-rose-600"
              >
                <Trash2 size={13} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function EnvironmentsSidebarPanel({
  environments,
  globals,
  projects,
  onUpdate,
  onSelectEnv,
}: {
  environments: ApiEnvironment[];
  globals: ApiKeyValue[];
  projects: VaultData['projects'];
  onUpdate: (recipe: (d: VaultData) => void) => Promise<void>;
  onSelectEnv: (id: string) => void;
}) {
  const { prompt, confirm } = useDialog();
  const [editingId, setEditingId] = useState<string>(environments[0]?.id ?? '__globals__');

  const addEnv = async () => {
    const name = await prompt({ title: '新建环境', placeholder: '例如：测试环境' });
    if (!name?.trim()) return;
    const env = newApiEnvironment({
      name: name.trim(),
      variables: [
        newApiKv({ key: 'baseUrl', value: 'http://localhost:8080', enabled: true }),
        newApiKv({ key: 'token', value: '', enabled: true }),
      ],
    });
    await onUpdate((d) => {
      const list = d.apiEnvironments ?? (d.apiEnvironments = []);
      list.push(env);
    });
    setEditingId(env.id);
    onSelectEnv(env.id);
  };

  const activeEnv = editingId === '__globals__' ? null : environments.find((e) => e.id === editingId);
  const rows = editingId === '__globals__' ? globals : activeEnv?.variables ?? [];

  const saveRows = (nextRows: ApiKeyValue[]) =>
    void onUpdate((d) => {
      if (editingId === '__globals__') {
        d.apiGlobalVariables = nextRows;
      } else {
        const target = (d.apiEnvironments ?? []).find((e) => e.id === editingId);
        if (target) {
          target.variables = nextRows;
          target.updatedAt = Date.now();
        }
      }
    });

  return (
    <div className="flex min-h-0 flex-1 flex-col p-2.5">
      <div className="mb-2 flex items-center gap-1.5">
        <Select
          value={editingId}
          onChange={(e) => {
            setEditingId(e.target.value);
            if (e.target.value !== '__globals__') onSelectEnv(e.target.value);
          }}
          className="h-8 flex-1 bg-surface !py-0 text-xs font-semibold"
        >
          <option value="__globals__">全局变量 (Globals)</option>
          {environments.map((e) => (
            <option key={e.id} value={e.id}>
              {e.name}
            </option>
          ))}
        </Select>
        <button
          type="button"
          title="新建环境"
          onClick={() => void addEnv()}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-gray-200 bg-surface text-gray-600 hover:bg-gray-100"
        >
          <Plus size={14} />
        </button>
        {activeEnv && (
          <button
            type="button"
            title="删除该环境"
            onClick={async () => {
              if (!(await confirm({ message: `删除环境「${activeEnv.name}」？`, danger: true })))
                return;
              await onUpdate((d) => {
                d.apiEnvironments = (d.apiEnvironments ?? []).filter((e) => e.id !== activeEnv.id);
                d.tombstones = d.tombstones ?? [];
                d.tombstones.push({ id: activeEnv.id, deletedAt: Date.now() });
              });
              setEditingId('__globals__');
            }}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-gray-200 bg-surface text-gray-400 hover:bg-rose-50 hover:text-rose-600"
          >
            <Trash2 size={13} />
          </button>
        )}
      </div>

      {activeEnv && projects.length > 0 && (
        <Select
          value={activeEnv.projectId ?? ''}
          onChange={(e) =>
            void onUpdate((d) => {
              const t = (d.apiEnvironments ?? []).find((x) => x.id === activeEnv.id);
              if (t) {
                t.projectId = e.target.value || undefined;
                t.updatedAt = Date.now();
              }
            })
          }
          className="mb-2 h-7 bg-surface !py-0 text-[11px]"
        >
          <option value="">不限定项目</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              关联项目：{p.name}
            </option>
          ))}
        </Select>
      )}

      <div className="min-h-0 flex-1 space-y-1.5 overflow-auto">
        {rows.map((r) => (
          <div key={r.id} className="flex items-center gap-1">
            <input
              type="checkbox"
              checked={r.enabled}
              onChange={(e) =>
                saveRows(rows.map((x) => (x.id === r.id ? { ...x, enabled: e.target.checked } : x)))
              }
            />
            <input
              value={r.key}
              onChange={(e) =>
                saveRows(rows.map((x) => (x.id === r.id ? { ...x, key: e.target.value } : x)))
              }
              placeholder="key"
              className="h-7 w-[40%] min-w-0 rounded border border-gray-200 bg-surface px-1.5 font-mono text-[11px] outline-none focus:border-brand-500"
            />
            <input
              value={r.value}
              onChange={(e) =>
                saveRows(rows.map((x) => (x.id === r.id ? { ...x, value: e.target.value } : x)))
              }
              placeholder="value"
              className="h-7 min-w-0 flex-1 rounded border border-gray-200 bg-surface px-1.5 font-mono text-[11px] outline-none focus:border-brand-500"
            />
            <button
              type="button"
              onClick={() => saveRows(rows.filter((x) => x.id !== r.id))}
              className="rounded p-1 text-gray-400 hover:text-rose-600"
            >
              <X size={12} />
            </button>
          </div>
        ))}
        <button
          type="button"
          onClick={() => saveRows([...rows, newApiKv()])}
          className="flex h-7 w-full items-center justify-center gap-1 rounded-lg border border-dashed border-gray-300 text-[11px] font-semibold text-gray-500 hover:border-brand-400 hover:text-brand-600"
        >
          <Plus size={12} /> 添加变量
        </button>
      </div>
    </div>
  );
}

function QuickVarPopover({
  variableMap,
  activeEnvironment,
  onClose,
  onQuickSet,
}: {
  variableMap: Record<string, string>;
  activeEnvironment: ApiEnvironment | null;
  onClose: () => void;
  onQuickSet: (key: string, val: string) => Promise<void>;
}) {
  const [newKey, setNewKey] = useState('');
  const [newVal, setNewVal] = useState('');
  const entries = Object.entries(variableMap);

  return (
    <div className="pem-pop absolute right-0 top-full z-40 mt-1.5 w-[340px] rounded-xl border border-gray-200 bg-surface p-3 shadow-xl">
      <div className="mb-2 flex items-center justify-between">
        <span className="text-xs font-bold text-gray-800">
          生效变量 {activeEnvironment ? `· ${activeEnvironment.name}` : ''}
        </span>
        <button type="button" onClick={onClose} className="text-gray-400 hover:text-gray-700">
          <X size={14} />
        </button>
      </div>
      {entries.length === 0 ? (
        <p className="py-2 text-xs text-gray-400">当前无生效变量</p>
      ) : (
        <div className="mb-2.5 max-h-48 space-y-1 overflow-auto font-mono text-[11px]">
          {entries.map(([k, v]) => (
            <div key={k} className="flex items-center gap-1.5 rounded bg-gray-50 px-2 py-1">
              <span className="font-bold text-prid">{`{{${k}}}`}</span>
              <input
                value={v}
                onChange={(e) => void onQuickSet(k, e.target.value)}
                className="min-w-0 flex-1 bg-transparent text-right text-gray-700 outline-none focus:underline"
              />
            </div>
          ))}
        </div>
      )}
      <div className="flex gap-1.5 border-t border-gray-100 pt-2">
        <input
          value={newKey}
          onChange={(e) => setNewKey(e.target.value)}
          placeholder="变量名 (baseUrl)"
          className="h-7 w-[42%] rounded border border-gray-200 px-2 font-mono text-[11px] outline-none focus:border-brand-500"
        />
        <input
          value={newVal}
          onChange={(e) => setNewVal(e.target.value)}
          placeholder="值"
          className="h-7 min-w-0 flex-1 rounded border border-gray-200 px-2 font-mono text-[11px] outline-none focus:border-brand-500"
        />
        <Button
          className="h-7 px-2 text-[11px]"
          disabled={!newKey.trim()}
          onClick={async () => {
            await onQuickSet(newKey.trim(), newVal);
            setNewKey('');
            setNewVal('');
          }}
        >
          写入
        </Button>
      </div>
    </div>
  );
}

function SaveRequestModal({
  request,
  collections,
  defaultProjectId,
  onClose,
  onSave,
}: {
  request: ApiRequestItem;
  collections: ApiCollection[];
  defaultProjectId?: string;
  onClose: () => void;
  onSave: (v: {
    collectionId: string;
    newCollectionName?: string;
    folderId?: string;
    requestName: string;
  }) => Promise<void>;
}) {
  const defaultCol =
    (defaultProjectId ? collections.find((c) => c.projectId === defaultProjectId) : undefined) ??
    collections[0];
  const [reqName, setReqName] = useState(request.name);
  const [colId, setColId] = useState(defaultCol?.id ?? '__new__');
  const [newColName, setNewColName] = useState('');
  const [folderId, setFolderId] = useState('');

  const selectedCol = collections.find((c) => c.id === colId);
  const folders = useMemo(() => (selectedCol ? listFoldersFlat(selectedCol.items) : []), [selectedCol]);

  return (
    <Modal title="保存请求到集合" onClose={onClose}>
      <div className="flex flex-col gap-3">
        <Input
          autoFocus
          value={reqName}
          onChange={(e) => setReqName(e.target.value)}
          placeholder="请求名称"
          className="text-xs"
        />
        <Select
          value={colId}
          onChange={(e) => {
            setColId(e.target.value);
            setFolderId('');
          }}
          className="text-xs"
        >
          {collections.map((c) => (
            <option key={c.id} value={c.id}>
              集合：{c.name}
            </option>
          ))}
          <option value="__new__">+ 新建集合</option>
        </Select>
        {colId === '__new__' && (
          <Input
            value={newColName}
            onChange={(e) => setNewColName(e.target.value)}
            placeholder="新集合名称"
            className="text-xs"
          />
        )}
        {folders.length > 0 && (
          <Select value={folderId} onChange={(e) => setFolderId(e.target.value)} className="text-xs">
            <option value="">根目录</option>
            {folders.map((f) => (
              <option key={f.id} value={f.id}>
                目录：{f.pathLabel}
              </option>
            ))}
          </Select>
        )}
        <div className="mt-1 flex justify-end gap-2">
          <Button variant="subtle" onClick={onClose}>
            取消
          </Button>
          <Button
            disabled={!reqName.trim() || (colId === '__new__' && !newColName.trim())}
            onClick={() =>
              void onSave({
                collectionId: colId === '__new__' ? '' : colId,
                newCollectionName: colId === '__new__' ? newColName : undefined,
                folderId: folderId || undefined,
                requestName: reqName,
              })
            }
          >
            保存
          </Button>
        </div>
      </div>
    </Modal>
  );
}

// ============================ 树与格式化辅助 ============================

function findFirstRequest(nodes: ApiTreeNode[]): ApiRequestItem | null {
  for (const n of nodes) {
    if (n.kind === 'request') return n;
    const hit = findFirstRequest(n.items);
    if (hit) return hit;
  }
  return null;
}

function findFolderInTree(nodes: ApiTreeNode[], folderId: string): ApiFolderItem | null {
  for (const n of nodes) {
    if (n.kind === 'folder') {
      if (n.id === folderId) return n;
      const sub = findFolderInTree(n.items, folderId);
      if (sub) return sub;
    }
  }
  return null;
}

function replaceRequestInTree(
  nodes: ApiTreeNode[],
  requestId: string,
  next: ApiRequestItem,
): boolean {
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    if (n.kind === 'request' && n.id === requestId) {
      nodes[i] = next;
      return true;
    }
    if (n.kind === 'folder' && replaceRequestInTree(n.items, requestId, next)) {
      n.updatedAt = Date.now();
      return true;
    }
  }
  return false;
}

function removeNodeFromTree(nodes: ApiTreeNode[], targetId: string): boolean {
  const idx = nodes.findIndex((n) => n.id === targetId);
  if (idx >= 0) {
    nodes.splice(idx, 1);
    return true;
  }
  for (const n of nodes) {
    if (n.kind === 'folder' && removeNodeFromTree(n.items, targetId)) {
      n.updatedAt = Date.now();
      return true;
    }
  }
  return false;
}

function insertAfterInTree(nodes: ApiTreeNode[], targetId: string, item: ApiTreeNode): boolean {
  const idx = nodes.findIndex((n) => n.id === targetId);
  if (idx >= 0) {
    nodes.splice(idx + 1, 0, item);
    return true;
  }
  for (const n of nodes) {
    if (n.kind === 'folder' && insertAfterInTree(n.items, targetId, item)) {
      return true;
    }
  }
  return false;
}

function renameNodeInTree(nodes: ApiTreeNode[], targetId: string, nextName: string): boolean {
  for (const n of nodes) {
    if (n.id === targetId) {
      n.name = nextName;
      n.updatedAt = Date.now();
      return true;
    }
    if (n.kind === 'folder' && renameNodeInTree(n.items, targetId, nextName)) {
      return true;
    }
  }
  return false;
}

function filterTreeNodes(nodes: ApiTreeNode[], q: string): ApiTreeNode[] {
  const out: ApiTreeNode[] = [];
  for (const n of nodes) {
    if (n.kind === 'request') {
      if (
        n.name.toLowerCase().includes(q) ||
        n.url.toLowerCase().includes(q) ||
        n.method.toLowerCase().includes(q)
      ) {
        out.push(n);
      }
    } else {
      if (n.name.toLowerCase().includes(q)) {
        out.push(n);
      } else {
        const sub = filterTreeNodes(n.items, q);
        if (sub.length > 0) out.push({ ...n, items: sub });
      }
    }
  }
  return out;
}

function listFoldersFlat(
  nodes: ApiTreeNode[],
  prefix = '',
): Array<{ id: string; pathLabel: string }> {
  const out: Array<{ id: string; pathLabel: string }> = [];
  for (const n of nodes) {
    if (n.kind === 'folder') {
      const label = prefix ? `${prefix} / ${n.name}` : n.name;
      out.push({ id: n.id, pathLabel: label });
      out.push(...listFoldersFlat(n.items, label));
    }
  }
  return out;
}

function upsertKv(list: ApiKeyValue[], key: string, value: string): void {
  const hit = list.find((v) => v.key.trim() === key);
  if (hit) {
    hit.value = value;
    hit.enabled = true;
  } else {
    list.push(newApiKv({ key, value, enabled: true }));
  }
}

function parseBulkHeaders(raw: string): ApiKeyValue[] {
  const out: ApiKeyValue[] = [];
  for (const line of raw.split(/\r?\n/)) {
    let trimmed = line.trim();
    if (!trimmed) continue;
    let enabled = true;
    if (trimmed.startsWith('//') || trimmed.startsWith('#')) {
      enabled = false;
      trimmed = trimmed.replace(/^(\/\/|#)\s*/, '');
    }
    const colon = trimmed.indexOf(':');
    if (colon <= 0) continue;
    out.push(
      newApiKv({
        key: trimmed.slice(0, colon).trim(),
        value: trimmed.slice(colon + 1).trim(),
        enabled,
      }),
    );
  }
  return out;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
