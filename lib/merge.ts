// ---------------------------------------------------------------------------
// 多设备同步的明文合并：按稳定 id 合并，逐项以 updatedAt 取较新者，
// 删除用墓碑（tombstone）表达，避免「已删项被旧副本复活」。
// 服务器对此一无所知——合并只在客户端解密后进行。
// ---------------------------------------------------------------------------
import type {
  Account,
  Environment,
  MemoItem,
  PlatformLink,
  Project,
  ProjectDoc,
  VaultSettings,
  VaultData,
  Workspace,
} from './types';
import { normalizeVaultData } from './vault-ops';
import { ensureVaultWorkspaces } from './workspace';

const PRUNE_MS = 365 * 24 * 60 * 60 * 1000; // 墓碑保留 365 天：长期离线的设备重连后，避免它带回的旧副本把已删项「复活」。

// 取较新者：updatedAt 不同则取较大；相等时用确定性的内容序列化做 tiebreaker，
// 保证两台设备对同一对版本合并出相同胜者，结果收敛、不会来回翻转。
function newer<T extends { updatedAt: number }>(a: T, b: T): T {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? a : b;
  return JSON.stringify(a) <= JSON.stringify(b) ? a : b;
}

export function mergeVaultData(
  local: VaultData,
  remote: VaultData,
  nowMs: number = Date.now(),
): VaultData {
  const localData = structuredClone(local);
  const remoteData = structuredClone(remote);
  ensureVaultWorkspaces(localData, localData.settings.updatedAt ?? nowMs);
  ensureVaultWorkspaces(remoteData, remoteData.settings.updatedAt ?? nowMs);

  // 合并双方墓碑，按 id 取最晚删除时间。
  const tomb = new Map<string, number>();
  for (const t of [...(localData.tombstones ?? []), ...(remoteData.tombstones ?? [])]) {
    tomb.set(t.id, Math.max(tomb.get(t.id) ?? 0, t.deletedAt));
  }

  const mergeAccount = (a: Account, b: Account): Account => newer(a, b);
  const mergeDoc = (a: ProjectDoc, b: ProjectDoc): ProjectDoc => newer(a, b);
  const mergeMemo = (a: MemoItem, b: MemoItem): MemoItem => newer(a, b);

  const mergeLink = (a: PlatformLink, b: PlatformLink): PlatformLink => {
    const base = newer(a, b);
    return { ...base, accounts: mergeList(a.accounts, b.accounts, tomb, mergeAccount) };
  };

  const mergeEnv = (a: Environment, b: Environment): Environment => {
    const base = newer(a, b);
    return { ...base, links: mergeList(a.links, b.links, tomb, mergeLink) };
  };

  const mergeProject = (a: Project, b: Project): Project => {
    const base = newer(a, b);
    return {
      ...base,
      docs: mergeList(a.docs ?? [], b.docs ?? [], tomb, mergeDoc),
      memos: mergeList(a.memos ?? [], b.memos ?? [], tomb, mergeMemo),
      environments: mergeList(a.environments, b.environments, tomb, mergeEnv),
    };
  };

  const mergeWorkspace = (a: Workspace, b: Workspace): Workspace => {
    const base = newer(a, b);
    const dashboard = mergeDashboard(a, b);
    const apiCollections = mergeList(
      a.apiCollections ?? [],
      b.apiCollections ?? [],
      tomb,
      newer,
    );
    const apiEnvironments = mergeList(
      a.apiEnvironments ?? [],
      b.apiEnvironments ?? [],
      tomb,
      newer,
    );
    const apiGlobalVariables = base.apiGlobalVariables ?? a.apiGlobalVariables ?? b.apiGlobalVariables;
    return {
      ...base,
      dashboard,
      projects: mergeList(a.projects, b.projects, tomb, mergeProject),
      ...(apiCollections.length > 0 ? { apiCollections } : { apiCollections: undefined }),
      ...(apiEnvironments.length > 0 ? { apiEnvironments } : { apiEnvironments: undefined }),
      ...(apiGlobalVariables ? { apiGlobalVariables } : {}),
    };
  };

  const workspaces = mergeWorkspaceList(
    localData.workspaces ?? [],
    remoteData.workspaces ?? [],
    tomb,
    mergeWorkspace,
  );
  const activeWorkspaceId = pickActiveWorkspace(localData, remoteData, workspaces);
  const activeProjects = workspaces.find((w) => w.id === activeWorkspaceId)?.projects ?? [];
  const activeDashboard = workspaces.find((w) => w.id === activeWorkspaceId)?.dashboard;

  const tombstones = [...tomb.entries()]
    .filter(([, d]) => d >= nowMs - PRUNE_MS)
    .map(([id, deletedAt]) => ({ id, deletedAt }));

  const result: VaultData = {
    version: Math.max(localData.version, remoteData.version),
    projects: activeProjects,
    settings: {
      ...mergeSettings(localData.settings, remoteData.settings),
      dashboard: activeDashboard,
    },
    workspaces,
    activeWorkspaceId,
    tombstones,
  };
  normalizeVaultData(result, nowMs);
  return result;
}

function mergeSettings(local: VaultSettings, remote: VaultSettings): VaultSettings {
  const localAt = local.updatedAt ?? 0;
  const remoteAt = remote.updatedAt ?? 0;
  // 旧数据没有 settings.updatedAt：保持历史行为，本机设置优先，避免升级后被旧远端覆盖。
  const pickLocal =
    localAt === 0 && remoteAt === 0
      ? true
      : localAt !== remoteAt
        ? localAt > remoteAt
        : // 极少数同毫秒冲突用确定性内容排序保证多端最终收敛。
          JSON.stringify(local) <= JSON.stringify(remote);
  const winner = pickLocal ? local : remote;
  const loser = pickLocal ? remote : local;

  // settings 整体取胜会抹掉只在另一台设备配置过的集成配置（CNB 令牌、同步目标）。
  // 胜方从未配置（undefined）时从败方保留；字段存在（含清空后的对象）不回填，删除能收敛。
  const merged = { ...winner };
  if (merged.cnb === undefined && loser.cnb !== undefined) merged.cnb = loser.cnb;
  if (merged.translate === undefined && loser.translate !== undefined) {
    merged.translate = loser.translate;
  } else if (merged.translate !== undefined && loser.translate?.providers !== undefined) {
    // 多台设备各自配置了不同 AI 服务商（如设备 A 配了 DeepSeek，设备 B 配了 Claude/OpenAI）时，
    // 顶层激活渠道与开关以较新的胜方为准，但按 providerId 合并两侧已配置的渠道密钥字典，互不冲掉。
    merged.translate = {
      ...merged.translate,
      providers: {
        ...loser.translate.providers,
        ...(merged.translate.providers ?? {}),
      },
    };
  }
  if (merged.syncTargets === undefined && loser.syncTargets !== undefined) {
    merged.syncTargets = loser.syncTargets;
  }
  return merged;
}

function mergeDashboard(a: Workspace, b: Workspace): Workspace['dashboard'] {
  const base = newer(a, b);
  return base.dashboard ?? a.dashboard ?? b.dashboard;
}

function pickActiveWorkspace(local: VaultData, remote: VaultData, workspaces: Workspace[]): string | undefined {
  const ids = new Set(workspaces.map((w) => w.id));
  // activeWorkspaceId 是当前设备的 UI 状态，不参与多端内容冲突裁决。
  // 同步拉回远端内容时必须优先保留本机当前工作区，避免页面在自动同步后跳到另一台设备的工作区。
  if (local.activeWorkspaceId && ids.has(local.activeWorkspaceId)) return local.activeWorkspaceId;
  if (remote.activeWorkspaceId && ids.has(remote.activeWorkspaceId)) return remote.activeWorkspaceId;
  return workspaces[0]?.id;
}

function mergeList<T extends { id: string; updatedAt: number }>(
  a: T[],
  b: T[],
  tomb: Map<string, number>,
  mergeOne: (x: T, y: T) => T,
): T[] {
  const byId = new Map<string, T>();
  for (const item of a) byId.set(item.id, item);
  for (const item of b) {
    const existing = byId.get(item.id);
    byId.set(item.id, existing ? mergeOne(existing, item) : item);
  }
  const out: T[] = [];
  for (const item of byId.values()) {
    const deletedAt = tomb.get(item.id);
    // 删除时间晚于或等于最后编辑时间 -> 视为已删除；否则是删除后又被编辑/重建 -> 保留。
    if (deletedAt !== undefined && deletedAt >= item.updatedAt) continue;
    out.push(item);
  }
  return out;
}

function mergeWorkspaceList(
  a: Workspace[],
  b: Workspace[],
  tomb: Map<string, number>,
  mergeOne: (x: Workspace, y: Workspace) => Workspace,
): Workspace[] {
  const byId = new Map<string, Workspace>();
  const byName = new Map<string, Workspace>();
  const key = (w: Workspace) => w.name.trim().toLowerCase();
  for (const item of a) {
    byId.set(item.id, item);
    byName.set(key(item), item);
  }
  for (const item of b) {
    // byName 的名字键可能已过时（该 id 在本轮更早的合并中被改名/取代）：解引用到 byId 的
    // 最新版本，且要求最新版本的名字仍与 item 匹配才算按名命中。否则改名后残留的名字键
    // 会把另一个同旧名的新工作区错误并入，导致其丢失。
    const nameHit = byName.get(key(item));
    const nameFresh = nameHit ? (byId.get(nameHit.id) ?? nameHit) : undefined;
    const existing =
      byId.get(item.id) ?? (nameFresh && key(nameFresh) === key(item) ? nameFresh : undefined);
    const merged =
      existing && existing.id !== item.id
        ? { ...mergeOne(existing, item), id: existing.id }
        : existing
          ? mergeOne(existing, item)
          : item;
    byId.set(merged.id, merged);
    byName.set(key(merged), merged);
  }
  const out: Workspace[] = [];
  for (const item of byId.values()) {
    const deletedAt = tomb.get(item.id);
    if (deletedAt !== undefined && deletedAt >= item.updatedAt) continue;
    out.push(item);
  }
  return out;
}
