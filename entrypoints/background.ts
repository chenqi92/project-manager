import { browser } from 'wxt/browser';
import {
  canonicalHost,
  fillCredentialsInPage,
  fillTotpInPage,
  fillUsernameInPage,
  getOrigin,
  linkMatchesCapture,
  linkMatchesUrl,
  registrableDomain,
  type CaptureLinkMatchTier,
} from '@/lib/autofill';
import { fromB64, toB64 } from '@/lib/crypto';
import { detectOAuthAuthorize } from '@/lib/federated-oauth';
import { allLinks, flatten, matchForUrl, search } from '@/lib/search';
import { buildExport, mergeVaults, parseImport } from '@/lib/import-export';
import type { Msg, MsgResponse } from '@/lib/messaging';
import { authorizeDrive, authorizeGoogleChrome } from '@/lib/oauth';
import { vaultBackend } from '@/lib/storage';
import { siteNameFromTitle } from '@/lib/site-name';
import { hasSyncRelevantChange, settingsStampFingerprint } from '@/lib/sync-change';
import { SyncClient } from '@/lib/sync';
import { generateTotp, parseTotp } from '@/lib/totp';
import {
  SyncEngineError,
  forcePullFromProvider,
  forcePushToProvider,
  migrateSyncSettings,
  providerFor,
  syncWithProvider,
  toTargetView,
} from '@/lib/sync-providers';
import { synologyLogin } from '@/lib/sync-providers/synology';
import {
  toTranslatePublicPrefs,
  translateImage,
  translateTexts,
  type TranslatePublicPrefs,
} from '@/lib/translate-providers';
import { VAULT_LOCKED_MSG } from '@/lib/types';
import type {
  AssistEntry,
  AssistSnapshot,
  BioEnrollmentPublic,
  CapturePending,
  CaptureSaveTarget,
  CaptureSuccessSignals,
  CaptureUpdateCandidate,
  PlatformLink,
  SyncState,
  SyncStateMap,
  SyncTarget,
  SyncTargetView,
  VaultData,
  VaultSettings,
  VaultStatus,
} from '@/lib/types';
import {
  envTagName,
  linkUrls,
  newAccount,
  newEnvironment,
  newLink,
  newProject,
  normalizeVaultData,
} from '@/lib/vault-ops';
import {
  allWorkspaceProjects,
  allWorkspacesData,
  commitWorkspaceDraft,
  preserveActiveWorkspace,
  workspaceScopedData,
} from '@/lib/workspace';
import {
  createEncryptedVault,
  decryptVaultData,
  emptyVaultData,
  enrollBiometric,
  reencryptData,
  removeBioEnrollment,
  rewrapDEK,
  unwrapDEK,
  unwrapDEKWithPrf,
} from '@/lib/vault-core';

const SESSION_DEK = 'dek';
const SYNC_STATE_KEY = 'syncState'; // 旧版单一自托管同步状态（迁移后仅用于清理）
const SYNC_MAP_KEY = 'syncStateMap'; // 按目标 id 的多端同步状态
const PENDING_KEY = 'pendingCapture';
const LOGIN_CANDIDATES_KEY = 'loginCaptureCandidates';
const LOGIN_CANDIDATE_TTL_MS = 5 * 60_000;
const AUTO_FILLS_KEY = 'recentAutoFills';
const AUTO_FILL_TTL_MS = 30 * 60_000;
// 按站点静默名单在 storage.local 的镜像：锁定时（解不开 vault 设置）也要能判断
// 「该站点不弹提示」，否则静默站点在锁定状态下仍会弹「已锁定」浮层。
// 注：内容脚本的动态注册本就把链接 origin 明文留在浏览器 profile 里，镜像不额外扩大暴露面。
const MUTED_MIRROR_KEY = 'assistMutedOrigins';
const LOCKED_MUTED_KEY = 'assistMutedPendingLocked';
const KNOWN_HOSTS_MIRROR_KEY = 'assistKnownHosts';
const SNOOZED_SESSION_KEY = 'assistSnoozedOrigins';
const TRANSLATE_PREFS_MIRROR_KEY = 'translatePublicPrefs';

// 全部仅存在于内存（SW 重启后从 session 恢复，浏览器关闭即丢失）。
let dek: Uint8Array | null = null;
let cachedData: VaultData | null = null;
let cachedSettingsFingerprint: string | null = null;
let autoLockMinutes = 15;
let syncTimer: ReturnType<typeof setTimeout> | null = null;
let clipboardOffscreenReady = false;
let pendingCaptures: Record<string, CapturePending> = {};
let loginCandidates: Record<string, LoginCaptureCandidate> = {};
let recentAutoFills: Record<string, RecentAutoFill> = {};
let foreignVaultPasswords: string[] = [];

type LoginCaptureCandidate = Pick<
  CapturePending,
  'origin' | 'url' | 'pageTitle' | 'username' | 'password' | 'tenant' | 'authProvider' | 'totp' | 'tabId'
> & {
  createdAt: number;
  /** 由 IdP 授权页导航建立（capture:oauthNav）：url 是合成的 origin 根，判定成功时不看「离开提交页」 */
  viaIdp?: boolean;
  /** viaIdp 候选的授权页 origin；用于把「站点→Auth0→Google」链式流程的最终 IdP 归到站点上 */
  idpOrigin?: string;
};

/** 最近一次由扩展执行的自动填充（按 tab+origin）：捕获到同样的凭据时不再提示保存/更新。 */
interface RecentAutoFill {
  origin: string;
  username: string;
  password: string;
  tenant?: string;
  tabId?: number;
  at: number;
}

export default defineBackground(() => {
  browser.storage.session
    .setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' })
    .catch(() => {});

  // 卸载时打开说明页：解释「卸载会清空本地数据」以及如何用同步/备份恢复。
  // 仅是事后告知（数据此时已被 Chrome 清除），帮助用户避免再次误删并指引恢复路径。
  browser.runtime.setUninstallURL?.('https://envmanager.yzs.ai/uninstall.html').catch(() => {});

  browser.idle.onStateChanged.addListener((state) => {
    if (state === 'active') return;
    // 本事件可能刚唤醒被回收的 service worker：模块变量还是默认值 15，
    // 必须先从会话恢复真实设置再决定，否则「永不锁定」也会被默认值误锁。
    void ensureRestored().then(() => {
      if (autoLockMinutes > 0) lock();
    });
  });

  // 右键菜单：在任意页面/链接/选区/图片上保存到保险箱或触发翻译（安装及 SW 启动时幂等注册）。
  const setupContextMenus = () => {
    try {
      if (!browser.contextMenus?.create) return;
      const createAll = () => {
        const items: Parameters<typeof browser.contextMenus.create>[0][] = [
          { id: 'save-to-vault', title: '保存到项目环境管家', contexts: ['page', 'link'] },
          { id: 'translate-page-bilingual', title: '沉浸式双语翻译当前页', contexts: ['page'] },
          { id: 'translate-page-replace', title: '沉浸式替换原文翻译当前页', contexts: ['page'] },
          { id: 'translate-selection', title: '翻译选中文本', contexts: ['selection'] },
          { id: 'translate-image', title: '翻译此图片', contexts: ['image'] },
        ];
        for (const item of items) {
          try {
            browser.contextMenus.create(item, () => {
              void (globalThis as { chrome?: { runtime?: { lastError?: unknown } } }).chrome?.runtime?.lastError;
            });
          } catch {
            // ignore duplicate menu item error
          }
        }
      };
      if (typeof browser.contextMenus.removeAll === 'function') {
        Promise.resolve(browser.contextMenus.removeAll()).then(createAll, createAll);
      } else {
        createAll();
      }
    } catch {
      // ignore in mocked environments
    }
  };

  browser.runtime.onInstalled.addListener((details) => {
    setupContextMenus();
    if (details.reason === 'install') {
      browser.tabs
        .create({ url: browser.runtime.getURL('/options.html?welcome=1') })
        .catch(() => browser.runtime.openOptionsPage());
    }
  });
  setupContextMenus();
  browser.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === 'translate-page-bilingual') {
      void triggerTabTranslate(tab?.id, 'bilingual');
      return;
    }
    if (info.menuItemId === 'translate-page-replace') {
      void triggerTabTranslate(tab?.id, 'replace');
      return;
    }
    if (info.menuItemId === 'translate-selection') {
      void triggerTabTranslate(tab?.id, 'selection', info.selectionText);
      return;
    }
    if (info.menuItemId === 'translate-image') {
      void triggerTabTranslate(tab?.id, 'image', info.srcUrl);
      return;
    }
    const url = info.linkUrl || info.pageUrl || tab?.url || '';
    const title = tab?.title || '';
    const target =
      browser.runtime.getURL('/options.html') +
      `?capture=1&url=${encodeURIComponent(url)}&title=${encodeURIComponent(title)}`;
    browser.tabs.create({ url: target });
  });

  // 登录捕获内容脚本：只在「保险箱内已有链接」且「用户已授权」的站点动态注册。
  // 同步/API/热榜等非登录站点即使有 host 权限，也不会被注册捕获脚本。
  refreshCaptureRegistration();
  browser.permissions.onAdded.addListener(() => refreshCaptureRegistration());
  browser.permissions.onRemoved.addListener(() => refreshCaptureRegistration());

  // 地址栏 "env" 关键字搜索。
  browser.omnibox.setDefaultSuggestion({ description: '搜索项目 / 环境 / 链接 / 账号…' });
  browser.omnibox.onInputChanged.addListener(async (text, suggest) => {
    await ensureRestored();
    if (!cachedData) {
      suggest([{ content: '__locked__', description: '🔒 先解锁保险箱后再搜索' }]);
      return;
    }
    const activeData = workspaceScopedData(cachedData);
    const hits = search(activeData, text).slice(0, 8);
    suggest(
      hits.map((h) => ({
        content: `acc:${h.accountId}`,
        description:
          escapeXml(`${h.linkName} · ${h.envName} · ${h.username || '—'}`) +
          (h.url ? ` <url>${escapeXml(h.url)}</url>` : ''),
      })),
    );
  });
  browser.omnibox.onInputEntered.addListener(async (text) => {
    await ensureRestored();
    if (!cachedData) {
      browser.action.openPopup?.().catch(() => {});
      return;
    }
    const activeData = workspaceScopedData(cachedData);
    const entry = text.startsWith('acc:')
      ? flatten(activeData).find((e) => e.accountId === text.slice(4))
      : search(activeData, text)[0];
    if (!entry?.url) return;
    await openAndFill(
      entry.url,
      entry.username,
      entry.password,
      cachedData.settings.autoSubmit === true,
      entry.tenant,
      entry.accountId,
    );
  });

  // 快捷键。
  browser.commands.onCommand.addListener(async (command) => {
    if (command === 'lock-vault') lock();
    else if (command === 'fill-current') await fillActiveTab();
    else if (command === 'toggle-translate') await triggerTabTranslate(undefined, 'toggle');
  });

  browser.runtime.onMessage.addListener((msg: Msg | { type?: string }, sender) => {
    if (msg.type === 'offscreen:clipboardWrite') return false;
    return handle(msg as Msg, sender);
  });
});

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function siteForFill(url: string): string {
  try {
    return registrableDomain(new URL(url).hostname);
  } catch {
    return '';
  }
}

/**
 * 注入凭据填充到所有 frame（带同主域护栏），并聚合各 frame 结果；site 为空时退回只填顶层 frame。
 * 使登录表单在「同主域跨域 iframe」（如阿里云 passport.aliyun.com 嵌在 account.aliyun.com）里也能被填。
 * 跨域 iframe 需扩展已获得该 iframe 域名的主机权限才会被注入（否则该 frame 被跳过）。
 */
async function injectCredentialFill(
  tabId: number,
  username: string,
  password: string,
  submit: boolean,
  url: string,
  tenant?: string,
  accountId?: string,
): Promise<ReturnType<typeof fillCredentialsInPage>> {
  const site = siteForFill(url);
  const res = await browser.scripting.executeScript({
    target: site ? { tabId, allFrames: true } : { tabId },
    func: fillCredentialsInPage,
    // executeScript 的 args 必须可 JSON 序列化：undefined 会让整个调用直接报错
    //（Value is unserializable），缺省一律用空串表示。
    args: [username, password, submit, site || '', tenant || '', accountId || ''],
  });
  const results = res
    .map((r) => r.result)
    .filter((r): r is NonNullable<typeof r> => Boolean(r));
  const merged =
    results.find((r) => r.ok === true) ??
    results.find((r) => r.reason && r.reason !== 'frame-not-allowed') ??
    results[0] ?? { ok: true };
  if (merged.ok === true) {
    await recordAutoFill(tabId, url, { username, password, tenant });
  }
  return merged;
}

/**
 * 登记一次由扩展执行的自动填充。登录捕获若发现提交的密码与刚填充的完全一致
 * （即用户没改动），就不再弹「更新账号 / 新建登录」提示。
 */
async function recordAutoFill(
  tabId: number | undefined,
  url: string,
  creds: { username: string; password: string; tenant?: string },
): Promise<void> {
  const origin = getOrigin(url);
  if (!origin || !creds.password) return;
  await ensureAutoFillsRestored();
  pruneAutoFills();
  recentAutoFills[pendingId(origin, tabId)] = {
    origin,
    username: creds.username,
    password: creds.password,
    tenant: creds.tenant,
    tabId,
    at: Date.now(),
  };
  await saveAutoFills();
}

function pruneAutoFills(): void {
  const cutoff = Date.now() - AUTO_FILL_TTL_MS;
  for (const [id, f] of Object.entries(recentAutoFills)) {
    if ((f.at ?? 0) < cutoff) delete recentAutoFills[id];
  }
}

async function ensureAutoFillsRestored(): Promise<void> {
  if (Object.keys(recentAutoFills).length > 0) return;
  const s = await browser.storage.session.get(AUTO_FILLS_KEY);
  recentAutoFills = (s[AUTO_FILLS_KEY] as Record<string, RecentAutoFill> | undefined) ?? {};
}

async function saveAutoFills(): Promise<void> {
  if (Object.keys(recentAutoFills).length > 0) {
    await browser.storage.session.set({ [AUTO_FILLS_KEY]: recentAutoFills });
  } else {
    await browser.storage.session.remove(AUTO_FILLS_KEY);
  }
}

/** 取该页面来源最近一次自动填充记录：优先同 tab，退回同源最新一条。 */
async function getRecentAutoFill(
  origin: string,
  tabId?: number,
): Promise<RecentAutoFill | null> {
  await ensureAutoFillsRestored();
  pruneAutoFills();
  const exact = recentAutoFills[pendingId(origin, tabId)];
  if (exact) return exact;
  const list = Object.values(recentAutoFills)
    .filter((f) => f.origin === origin)
    .sort((a, b) => b.at - a.at);
  if (tabId !== undefined) {
    const sameTab = list.find((f) => f.tabId === tabId);
    if (sameTab) return sameTab;
  }
  return list[0] ?? null;
}

/** 快捷键「填充当前页」：唯一匹配则直接填，否则打开 popup 让用户选。 */
async function fillActiveTab(): Promise<void> {
  await ensureRestored();
  if (!cachedData) {
    browser.action.openPopup?.().catch(() => {});
    return;
  }
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url) return;
  const matches = matchForUrl(allWorkspacesData(cachedData), tab.url);
  if (matches.length === 1) {
    const m = matches[0]!;
    await injectCredentialFill(
      tab.id,
      m.username,
      m.password,
      cachedData.settings.autoSubmit === true,
      m.url,
      m.tenant,
      m.accountId,
    );
  } else {
    browser.action.openPopup?.().catch(() => {});
  }
}

/** 消息发送方的最小结构（来自 chrome.runtime.MessageSender）。 */
type MsgSender = { url?: string; origin?: string; tab?: { id?: number; windowId?: number } };

async function handle(msg: Msg, sender?: MsgSender): Promise<MsgResponse<unknown>> {
  // 来源校验：网页内容脚本只允许走捕获/助手消息；其它特权消息只接受扩展自身页面
  // （popup / options，chrome-extension://）发起，阻止被注入网页的脚本索取解密明文。
  const senderUrl = sender?.url ?? '';
  const pageMessage =
    msg.type === 'capture:candidate' ||
    msg.type === 'capture:successCheck' ||
    msg.type === 'capture:oauthNav' ||
    msg.type === 'capture:login' ||
    msg.type === 'capture:save' ||
    msg.type === 'capture:editSave' ||
    msg.type === 'capture:dismiss' ||
    msg.type === 'capture:muteReprompt' ||
    msg.type === 'capture:cancelCandidate' ||
    msg.type === 'ui:openUnlock' ||
    msg.type === 'assist:matches' ||
    msg.type === 'assist:muteSite' ||
    msg.type === 'assist:snoozeSite' ||
    msg.type === 'assist:fillUsername' ||
    msg.type === 'assist:fill' ||
    msg.type === 'assist:fillTotp' ||
    msg.type === 'translate:prefs' ||
    msg.type === 'translate:batch' ||
    msg.type === 'translate:image' ||
    msg.type === 'translate:muteOrigin';
  if ((senderUrl.startsWith('http://') || senderUrl.startsWith('https://')) && !pageMessage) {
    return { ok: false, error: '来源不可信' };
  }
  try {
    return { ok: true, data: await route(msg, sender) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

async function route(msg: Msg, sender?: MsgSender): Promise<unknown> {
  switch (msg.type) {
    case 'vault:status':
      return getStatus();

    case 'vault:create': {
      if (await vaultBackend.load()) throw new Error('保险箱已存在，请直接解锁');
      const data = emptyVaultData();
      if (msg.kdf) data.settings.kdf = msg.kdf;
      const { encrypted, dek: newDek } = await createEncryptedVault(
        data,
        msg.password,
        data.settings.kdf,
      );
      await vaultBackend.save(encrypted);
      await setUnlocked(newDek, data);
      return getStatus();
    }

    case 'vault:unlock': {
      const enc = await vaultBackend.load();
      if (!enc) throw new Error('尚未创建保险箱');
      let newDek: Uint8Array;
      try {
        newDek = await unwrapDEK(enc, msg.password);
      } catch {
        throw new Error('主密码错误');
      }
      await setUnlocked(newDek, await decryptVaultData(enc, newDek));
      return getStatus();
    }

    case 'vault:lock':
      lock();
      return getStatus();

    case 'vault:get':
      return requireData();

    case 'vault:save': {
      await requireUnlocked();
      const before = structuredClone(cachedData!);
      await persistData(msg.data, { adoptActiveWorkspace: msg.switchWorkspace === true });
      if (hasSyncRelevantChange(before, cachedData!)) scheduleAutoSync();
      return;
    }

    case 'vault:changePassword': {
      await requireUnlocked();
      const enc = await vaultBackend.load();
      if (!enc) throw new Error('保险箱不存在');
      try {
        await unwrapDEK(enc, msg.current);
      } catch {
        throw new Error('当前主密码错误');
      }
      await vaultBackend.save(await rewrapDEK(enc, dek!, msg.next));
      return;
    }

    case 'vault:export': {
      const data = await requireData();
      // 可选导出范围：只导出选中的项目（projectIds 为空/缺省时导出全部）。
      const activeData = workspaceScopedData(data);
      const activeWorkspace = (data.workspaces ?? []).find((w) => w.id === data.activeWorkspaceId);
      const scoped =
        msg.projectIds && msg.projectIds.length
          ? {
              ...data,
              projects: activeData.projects.filter((p) => msg.projectIds!.includes(p.id)),
              settings: { ...data.settings, dashboard: activeWorkspace?.dashboard },
              workspaces: activeWorkspace
                ? [
                    {
                      ...activeWorkspace,
                      projects: activeData.projects.filter((p) => msg.projectIds!.includes(p.id)),
                    },
                  ]
                : undefined,
            }
          : data;
      return buildExport(scoped, msg.mode, msg.password);
    }

    case 'vault:import': {
      const data = await requireData();
      const incoming = await parseImport(msg.format, msg.content, msg.password);
      const { data: merged, imported } = mergeVaults(data, incoming, msg.mode);
      await persistData(merged);
      scheduleAutoSync();
      return { status: await getStatus(), imported };
    }

    case 'vault:reset':
      lock();
      await vaultBackend.clear();
      await browser.storage.local.remove(SYNC_STATE_KEY);
      await browser.storage.local.remove(MUTED_MIRROR_KEY);
      await browser.storage.local.remove(LOCKED_MUTED_KEY);
      await browser.storage.local.remove(KNOWN_HOSTS_MIRROR_KEY);
      await browser.storage.local.remove(TRANSLATE_PREFS_MIRROR_KEY);
      await browser.storage.session.remove(SNOOZED_SESSION_KEY).catch(() => {});
      await unregisterAssistScripts();
      await browser.scripting
        .unregisterContentScripts({ ids: ['json-viewer', 'immersive-translate'] })
        .catch(() => {});
      return getStatus();

    case 'activity':
      // 自动锁定由系统空闲检测驱动（chrome.idle，从最后一次键鼠输入起算），
      // 不再有「解锁后固定时长」的定时器需要重置。保留消息避免旧 UI 调用报错。
      return;

    case 'clipboard:clearLater':
      await scheduleClipboardClear(msg.clearMs);
      return;

    case 'ui:openUnlock': {
      // 主密码只能在扩展自身安全上下文里输入（绝不能在网页注入的浮层里，页面可键盘记录/读取）。
      const encForBio = await vaultBackend.load();
      const hasBio = (encForBio?.bioEnrollments?.length ?? 0) > 0;
      if (hasBio) {
        // 已启用生物识别：WebAuthn 必须在持久页面里跑（popup 会因系统指纹弹窗失焦而关闭）。
        // 打开解锁标签页——LockScreen 挂载即自动触发 Touch ID，解锁成功后本页自请求关闭、回到原网页。
        await browser.tabs
          .create({ url: browser.runtime.getURL('/options.html?unlock=1') })
          .catch(() => browser.runtime.openOptionsPage());
      } else {
        // 无生物识别：弹出工具栏「小弹窗」输主密码——不整页跳转、网页读不到；不可用时回退开标签页。
        try {
          if (!browser.action.openPopup) throw new Error('no openPopup');
          await browser.action.openPopup();
        } catch {
          await browser.tabs
            .create({ url: browser.runtime.getURL('/options.html?unlock=1') })
            .catch(() => browser.runtime.openOptionsPage());
        }
      }
      return;
    }

    case 'ui:closeSelf':
      if (sender?.tab?.id != null) await browser.tabs.remove(sender.tab.id).catch(() => {});
      return;

    // ---------------- 生物识别 ----------------
    case 'vault:bioEnrollments': {
      const enc = await vaultBackend.load();
      const list: BioEnrollmentPublic[] = (enc?.bioEnrollments ?? []).map((e) => ({
        id: e.id,
        label: e.label,
        credentialId: e.credentialId,
        prfSalt: e.prfSalt,
      }));
      return list;
    }

    case 'vault:unlockWithPrf': {
      const enc = await vaultBackend.load();
      if (!enc) throw new Error('尚未创建保险箱');
      let newDek: Uint8Array;
      try {
        newDek = await unwrapDEKWithPrf(enc, msg.enrollmentId, fromB64(msg.prfOutput));
      } catch {
        throw new Error('生物识别校验失败');
      }
      await setUnlocked(newDek, await decryptVaultData(enc, newDek));
      return getStatus();
    }

    case 'vault:enrollBio': {
      await requireUnlocked();
      const enc = await vaultBackend.load();
      if (!enc) throw new Error('保险箱不存在');
      const next = await enrollBiometric(enc, dek!, {
        label: msg.label,
        credentialId: msg.credentialId,
        prfSalt: msg.prfSalt,
        prfOutput: fromB64(msg.prfOutput),
      });
      await vaultBackend.save(next);
      return;
    }

    case 'vault:removeBio': {
      await requireUnlocked();
      const enc = await vaultBackend.load();
      if (!enc) throw new Error('保险箱不存在');
      await vaultBackend.save(removeBioEnrollment(enc, msg.enrollmentId));
      return;
    }

    // ---------------- 多端同步 ----------------
    case 'sync:targets':
      return { targets: await listTargetViews(), autoSync: cachedData?.settings.syncAuto !== false };

    case 'sync:targetSave': {
      const data = await requireData();
      const targets = data.settings.syncTargets ?? (data.settings.syncTargets = []);
      const idx = targets.findIndex((t) => t.id === msg.target.id);
      const next = idx >= 0 ? mergeTargetSecrets(targets[idx]!, msg.target) : msg.target;
      if (idx >= 0) targets[idx] = next;
      else targets.push(next);
      await persistData(data);
      return { id: next.id, targets: await listTargetViews() };
    }

    case 'sync:targetRemove': {
      const data = await requireData();
      const targets = data.settings.syncTargets ?? [];
      const target = targets.find((t) => t.id === msg.id);
      if (target) {
        try {
          await providerFor(target).remove();
        } catch {
          /* 远端删除失败不阻断本地移除 */
        }
      }
      data.settings.syncTargets = targets.filter((t) => t.id !== msg.id);
      await persistData(data);
      await removeTargetState(msg.id);
      return { targets: await listTargetViews() };
    }

    case 'sync:targetPreflight': {
      const existing = cachedData?.settings.syncTargets?.find((t) => t.id === msg.target.id);
      const effective = existing ? mergeTargetSecrets(existing, msg.target) : msg.target;
      return providerFor(effective).preflight();
    }

    case 'sync:listDir': {
      // 已保存目标用 id 取出含密钥的存储版本；编辑中的草稿直接用传入 target。
      const target = msg.id ? findTarget(msg.id) : msg.target;
      if (!target) throw new Error('缺少同步目标');
      const provider = providerFor(target);
      if (!provider.listDir) throw new Error('该类型暂不支持目录浏览');
      return { folders: await provider.listDir(msg.path) };
    }

    case 'sync:targetSync':
      return runTargetSync(findTarget(msg.id), {
        foreignPassword: msg.foreignPassword,
        confirmFirstPush: msg.confirmFirstPush,
      });

    case 'sync:targetPush': {
      await requireUnlocked();
      const enc = await vaultBackend.load();
      if (!enc) throw new Error('保险箱不存在');
      const target = findTarget(msg.id);
      try {
        const { tag } = await forcePushToProvider(providerFor(target), enc);
        await setTargetState(target.id, { lastSyncAt: Date.now(), remoteTag: tag, lastError: undefined });
      } catch (e) {
        await setTargetState(target.id, { lastError: errMsg(e) });
        throw e;
      }
      return;
    }

    case 'sync:targetPull': {
      await requireUnlocked();
      const enc = await vaultBackend.load();
      if (!enc) throw new Error('保险箱不存在');
      const target = findTarget(msg.id);
      try {
        const res = await forcePullFromProvider(providerFor(target), enc, dek!, {
          foreignPassword: msg.foreignPassword,
          foreignPasswords: syncForeignPasswordCandidates(msg.foreignPassword),
        });
        if (res.kind === 'foreign') return { foreign: true };
        rememberForeignPassword(msg.foreignPassword);
        if (res.kind === 'replaced') {
          await adoptSyncedVault(res.localEncrypted);
          await setTargetState(target.id, { lastSyncAt: Date.now(), remoteTag: res.tag, lastError: undefined });
        }
      } catch (e) {
        await setTargetState(target.id, { lastError: errMsg(e) });
        throw e;
      }
      return { foreign: false };
    }

    case 'sync:now':
      await syncAllEnabled();
      return;

    case 'sync:oauthAuthorize':
      if (msg.driveType === 'google-drive' && msg.authMode === 'chrome') {
        await authorizeGoogleChrome({ forceRefresh: msg.forceRefresh });
        return { chromeAuthorized: true };
      }
      return authorizeDrive(msg.driveType, msg.clientId, msg.clientSecret);

    case 'sync:synologyAuthorize': {
      // 用 OTP 登录群晖并申领受信设备令牌（did）；无 2FA 时 did 为空但登录已验证。
      const { did } = await synologyLogin(msg.baseUrl, {
        account: msg.account,
        password: msg.password,
        otpCode: msg.otpCode,
      });
      return { did: did ?? '' };
    }

    case 'sync:synologyRebind': {
      // 换设备/令牌失效后用已存的账号密码 + 新 OTP 重新申领 did，并持久化。
      await requireUnlocked();
      const data = await requireData();
      const target = (data.settings.syncTargets ?? []).find((x) => x.id === msg.id);
      if (!target) throw new Error('找不到该同步目标');
      const rec = target as unknown as {
        type: string;
        baseUrl?: string;
        account?: string;
        password?: string;
        did?: string;
      };
      if (rec.type !== 'synology') throw new Error('该目标不是群晖');
      const { did } = await synologyLogin(String(rec.baseUrl ?? ''), {
        account: String(rec.account ?? ''),
        password: String(rec.password ?? ''),
        otpCode: msg.otp,
      });
      rec.did = did ?? '';
      await persistData(data);
      return { ok: true };
    }

    case 'vault:adopt': {
      const client = new SyncClient(msg.serverUrl, msg.token);
      const remote = await client.pull();
      if (!remote) throw new Error('服务器上没有可恢复的保险箱');
      await vaultBackend.save(remote);
      const meta = await client.meta();
      await saveSyncState({ serverRevision: meta.revision, lastSyncAt: Date.now() });
      lock(); // 用该保险箱的主密码重新解锁
      return getStatus();
    }

    case 'tab:openAndFill':
      return openAndFill(msg.url, msg.username, msg.password, msg.submit, msg.tenant, msg.accountId);

    case 'capture:markAutoFill':
      // 仅扩展页面可发（pageMessage 白名单外）：popup 直填成功后登记，捕获时据此跳过提示。
      await recordAutoFill(msg.tabId, msg.url, {
        username: msg.username,
        password: msg.password,
        tenant: msg.tenant,
      });
      return;

    case 'assist:matches':
      return assistMatches(sender, msg.url);

    case 'assist:muteSite': {
      // 只信任 sender 的真实来源：页面只能静默它自己。
      const trusted = senderOrigin(sender);
      if (!trusted) throw new Error('无法确认当前网页来源');
      await muteAssistSite(trusted);
      return;
    }

    case 'assist:snoozeSite': {
      // 页面只能对自己「本会话不再自动弹出」；不进静默名单，仅存 storage.session。
      const trusted = senderOrigin(sender);
      if (!trusted) throw new Error('无法确认当前网页来源');
      await snoozeAssistSite(trusted);
      return;
    }

    case 'assist:fillUsername':
      return assistFillUsername(sender, msg.accountId, msg.submit === true, msg.url);

    case 'assist:fill':
      return assistFill(sender, msg.accountId, msg.submit === true, msg.url);

    case 'assist:fillTotp':
      return assistFillTotp(sender, msg.accountId, msg.submit === true, msg.url);

    case 'capture:candidate': {
      const trusted = senderOrigin(sender);
      if (!trusted || trusted !== getOrigin(msg.url)) return;
      await handleCaptureCandidate(
        trusted,
        msg.url,
        msg.username,
        msg.password,
        sender?.tab?.id,
        msg.title,
        msg.totp,
        msg.authProvider,
        msg.tenant,
      );
      return;
    }
    case 'capture:successCheck': {
      const trusted = senderOrigin(sender);
      if (!trusted || trusted !== getOrigin(msg.url)) return null;
      return handleCaptureSuccessCheck(trusted, msg.url, msg.signals, sender?.tab?.id, msg.title);
    }
    case 'capture:oauthNav': {
      // 只信任 sender 的真实来源：授权页 URL 必须就是发消息的页面自己。
      const trusted = senderOrigin(sender);
      if (!trusted || trusted !== getOrigin(msg.url)) return;
      await handleOAuthNav(trusted, msg.url, sender?.tab?.id);
      return;
    }
    case 'capture:login': {
      // 只信任 sender 的真实来源，丢弃消息体里可被伪造的 origin 字段；并要求 url 同源。
      const trusted = senderOrigin(sender);
      if (!trusted || trusted !== getOrigin(msg.url)) return;
      return handleCaptureLogin(
        trusted,
        msg.url,
        msg.username,
        msg.password,
        sender?.tab?.id,
        {},
        msg.title,
        msg.totp,
        msg.authProvider,
        msg.tenant,
      );
    }
    case 'capture:manual': {
      const origin = getOrigin(msg.url);
      if (!origin) throw new Error('当前网页地址不支持保存登录');
      if (msg.tabId !== undefined) {
        const tab = await browser.tabs.get(msg.tabId).catch(() => null);
        if (tab?.url && getOrigin(tab.url) !== origin) {
          throw new Error('当前网页已变化，请重新捕获');
        }
      }
      return handleCaptureLogin(
        origin,
        msg.url,
        msg.username,
        msg.password,
        msg.tabId,
        {
          allowUnknownOrigin: true,
        },
        msg.title,
        msg.totp,
        undefined,
        msg.tenant,
      );
    }
    case 'capture:pending':
      await requireUnlocked();
      return getPending(msg.id);
    case 'capture:save':
      await applyCapture(msg.id, senderOrigin(sender), sender?.tab?.id, msg.accountId, {
        username: msg.username,
        accountLabel: msg.accountLabel,
        tenant: msg.tenant,
        targetLinkId: msg.targetLinkId,
        targetProjectId: msg.targetProjectId,
        newProjectName: msg.newProjectName,
        targetWorkspaceId: msg.targetWorkspaceId,
      });
      return;
    case 'capture:editSave':
      await openCaptureEditor(msg.id, senderOrigin(sender), sender?.tab?.id);
      return;
    case 'capture:dismiss':
      await clearPending(msg.id, senderOrigin(sender), sender?.tab?.id);
      return;
    case 'capture:muteReprompt':
      await muteRepromptPending(msg.id, senderOrigin(sender), sender?.tab?.id);
      return;
    case 'capture:cancelCandidate': {
      const trusted = senderOrigin(sender);
      if (!trusted) return;
      await cancelLoginCandidate(trusted, sender?.tab?.id);
      return;
    }
    case 'translate:prefs':
      return getTranslatePublicPrefs();
    case 'translate:batch': {
      await ensureRestored();
      const texts = Array.isArray(msg.texts) ? msg.texts.slice(0, 40) : [];
      if (texts.length === 0) return { translations: [], provider: 'google-free' };
      const settings = cachedData?.settings.translate ?? (await readMirroredTranslateSettings());
      return translateTexts(
        {
          texts,
          sourceLang: msg.sourceLang,
          targetLang: msg.targetLang,
          vaultLocked: !dek || !cachedData,
        },
        settings,
      );
    }
    case 'translate:image': {
      await ensureRestored();
      const settings = cachedData?.settings.translate ?? (await readMirroredTranslateSettings());
      const acquired = await acquireImageForTranslate(msg, sender);
      return translateImage(
        {
          dataUrl: acquired.dataUrl,
          width: acquired.width,
          height: acquired.height,
          targetLang: msg.targetLang,
          vaultLocked: !dek || !cachedData,
        },
        settings,
      );
    }
    case 'translate:muteOrigin': {
      const trusted = senderOrigin(sender);
      if (!trusted) return;
      await muteTranslateOrigin(trusted, msg.muted !== false);
      return;
    }
    case 'translate:test': {
      await ensureRestored();
      const started = Date.now();
      const res = await translateTexts(
        {
          texts: [msg.text || ' Immersive translation makes reading effortless.'],
          targetLang: msg.targetLang || cachedData?.settings.translate?.targetLang || 'zh-CN',
          overrideProvider: msg.provider,
          overrideCredential: msg.credential,
          vaultLocked: !dek || !cachedData,
        },
        cachedData?.settings.translate,
      );
      return {
        translation: res.translations[0] ?? '',
        provider: res.provider,
        timeMs: Math.max(1, Date.now() - started),
      };
    }
    case 'translate:tabCmd': {
      await triggerTabTranslate(msg.tabId, msg.action, msg.text);
      return { ok: true };
    }
  }
}

// --------------------------- 网页内助手 / 登录捕获 ---------------------------

function senderOrigin(sender?: MsgSender): string | null {
  const raw = sender?.origin ?? '';
  if (raw.startsWith('http://') || raw.startsWith('https://')) return raw;
  return getOrigin(sender?.url ?? '');
}

function senderPageUrl(sender?: MsgSender): string | null {
  const origin = senderOrigin(sender);
  if (!origin) return null;
  if (sender?.url && getOrigin(sender.url) === origin) return sender.url;
  return `${origin}/`;
}

function toAssistEntry(e: ReturnType<typeof matchForUrl>[number]): AssistEntry {
  return {
    accountId: e.accountId,
    projectName: e.projectName,
    envName: e.envName,
    envKind: e.envKind as AssistEntry['envKind'],
    linkName: e.linkName,
    accountLabel: e.accountLabel,
    username: e.username,
    tenant: e.tenant,
    hasTotp: Boolean(e.totp),
  };
}

/**
 * 助手匹配用的页面 URL：优先采信页面上报的完整 location.href（含 SPA 路由/hash/子路径），
 * 但必须与消息来源同源才作数——否则退回 sender 元数据（可能只有 origin/）。
 * 这样「读取（自动填充提示）」和「保存（登录捕获）」两侧看到的是同一个完整地址，
 * path-prefix / exact-url 链接不会再出现「访问不弹提示、保存却能合并」的不一致。
 */
function assistPageUrl(sender?: MsgSender, reportedUrl?: string): string | null {
  const origin = senderOrigin(sender);
  if (origin && reportedUrl && getOrigin(reportedUrl) === origin) return reportedUrl;
  return senderPageUrl(sender);
}

async function assistMatches(sender?: MsgSender, reportedUrl?: string): Promise<AssistSnapshot> {
  await ensureRestored();
  const origin = senderOrigin(sender) ?? '';
  const enabled =
    cachedData?.settings.webAssist !== false || cachedData?.settings.webAssistAllSites === true;
  if (!dek || !cachedData) {
    // 锁定时读不到 vault 设置，用 storage.local 镜像判断静默与是否已收录站点，
    // 避免静默站点或从未收录的陌生网站在锁定状态下乱弹「已锁定」提示。
    const muted = origin ? await assistSiteMutedWhileLocked(origin) : false;
    const hasSavedSite = origin && !muted ? await assistSiteKnownWhileLocked(origin) : false;
    return {
      locked: true,
      enabled: false,
      hasSavedSite,
      muted,
      origin,
      autoSubmit: false,
      theme: 'system',
      matches: [],
    };
  }
  const muted = origin ? assistSiteMuted(cachedData, origin) : false;
  // 本会话「不再自动弹出」：不进静默名单，仅本次浏览器会话内不自动弹登录横幅（保存提示 / 手动填充不受影响）。
  const snoozed = origin ? await assistSiteSnoozed(origin) : false;
  const pageUrl = assistPageUrl(sender, reportedUrl);
  // 跨全部工作区匹配：工作区只用于展示分组，其它工作区存的账号也要能在该网站弹出顶部横幅。
  const matches =
    enabled && !muted && !snoozed && pageUrl
      ? matchForUrl(allWorkspacesData(cachedData), pageUrl).map(toAssistEntry)
      : [];
  return {
    locked: false,
    enabled,
    muted,
    origin,
    autoSubmit: cachedData.settings.autoSubmit === true,
    autoFlow: cachedData.settings.autoFlow !== false,
    theme: cachedData.settings.theme ?? 'system',
    capturePromptPlacement: cachedData.settings.capturePromptPlacement ?? 'top-right',
    matches,
  };
}

async function findAssistEntry(
  sender: MsgSender | undefined,
  accountId: string,
  reportedUrl?: string,
) {
  const data = await requireData();
  const pageUrl = assistPageUrl(sender, reportedUrl);
  if (!pageUrl) throw new Error('无法确认当前网页来源');
  const entry = matchForUrl(allWorkspacesData(data), pageUrl).find((e) => e.accountId === accountId);
  if (!entry) throw new Error('该账号与当前网页来源不匹配，已阻止填充');
  const tabId = sender?.tab?.id;
  if (tabId === undefined) throw new Error('无法定位当前标签页');
  return { data, entry, tabId };
}

async function assistFillUsername(
  sender: MsgSender | undefined,
  accountId: string,
  submit: boolean,
  reportedUrl?: string,
): Promise<unknown> {
  const { entry, tabId } = await findAssistEntry(sender, accountId, reportedUrl);
  const res = await browser.scripting.executeScript({
    target: { tabId },
    func: fillUsernameInPage,
    args: [entry.username, submit],
  });
  return res[0]?.result ?? { ok: true };
}

async function assistFill(
  sender: MsgSender | undefined,
  accountId: string,
  submit: boolean,
  reportedUrl?: string,
): Promise<unknown> {
  const { entry, tabId } = await findAssistEntry(sender, accountId, reportedUrl);
  return injectCredentialFill(tabId, entry.username, entry.password, submit, entry.url, entry.tenant, entry.accountId);
}

async function assistFillTotp(
  sender: MsgSender | undefined,
  accountId: string,
  submit: boolean,
  reportedUrl?: string,
): Promise<unknown> {
  const { entry, tabId } = await findAssistEntry(sender, accountId, reportedUrl);
  if (!entry.totp) throw new Error('该账号没有 TOTP');
  const cfg = parseTotp(entry.totp);
  if (!cfg) throw new Error('TOTP 密钥无效');
  const { code } = await generateTotp(cfg, Date.now());
  const res = await browser.scripting.executeScript({
    target: { tabId },
    func: fillTotpInPage,
    args: [code, submit],
  });
  return res[0]?.result ?? { ok: true };
}

async function refreshCaptureRegistration(): Promise<void> {
  try {
    await ensureRestored();
    await registerCaptureForData(cachedData);
  } catch (e) {
    console.warn('refreshCaptureRegistration failed:', e);
  }
}

async function registerCaptureForData(data: VaultData | null): Promise<void> {
  try {
    if (!data) return;
    // 静默名单与已收录站点镜像与脚本注册同步刷新：解锁 / 保存 / 采纳同步数据都会走到这里。
    await syncMutedOriginsMirror(data);
    await syncKnownHostsMirror(data);
    await syncTranslatePrefsMirror(data);
    // 注册要覆盖全部工作区的链接 origin，否则其它工作区的站点上内容脚本根本不跑，顶栏无从弹出。
    const activeData = allWorkspacesData(data);
    await unregisterAssistScripts();
    const perms = await browser.permissions.getAll();
    const granted = perms.origins ?? [];
    // JSON 自动格式化与沉浸式翻译独立于登录捕获：按设置 + 全站权限单独注册，早退时不受下面 origin 为空影响。
    await registerJsonViewer(data, granted);
    await registerImmersiveTranslate(data, granted);
    const knownOrigins = captureMatchPatterns(activeData).filter((pattern) =>
      hasOriginPermission(pattern, granted),
    );
    const assistEnabled =
      data.settings.webAssist !== false || data.settings.webAssistAllSites === true;
    const allSiteOrigins: string[] = [];
    if (data.settings.webAssistAllSites === true) {
      if (hasOriginPermission('https://*/*', granted)) allSiteOrigins.push('https://*/*');
      if (hasOriginPermission('http://*/*', granted)) allSiteOrigins.push('http://*/*');
    }
    const origins = [...new Set([...(assistEnabled ? allSiteOrigins : []), ...knownOrigins])];
    if (origins.length === 0) return;
    await browser.scripting.registerContentScripts([
      {
        id: assistEnabled ? 'web-assist' : 'capture',
        js: [assistEnabled ? 'web-assist.js' : 'capture.js'],
        matches: origins,
        runAt: 'document_idle',
      },
    ]);
  } catch (e) {
    console.warn('registerCapture failed:', e);
  }
}

function captureMatchPatterns(data: VaultData): string[] {
  const out = new Set<string>();
  for (const proj of data.projects)
    for (const env of proj.environments)
      for (const link of env.links)
        for (const url of linkUrls(link)) {
          const origin = getOrigin(url);
          if (origin) out.add(`${origin}/*`);
        }
  return [...out];
}

function hasOriginPermission(pattern: string, granted: string[]): boolean {
  if (granted.includes(pattern) || granted.includes('<all_urls>')) return true;
  if (pattern.startsWith('https://') && granted.includes('https://*/*')) return true;
  if (pattern.startsWith('http://') && granted.includes('http://*/*')) return true;
  return false;
}

async function handleCaptureCandidate(
  origin: string,
  url: string,
  username: string,
  password: string,
  tabId?: number,
  pageTitle?: string,
  rawTotp?: string,
  rawAuthProvider?: string,
  rawTenant?: string,
): Promise<void> {
  await ensureRestored();
  const authProvider = cleanAuthProvider(rawAuthProvider);
  const nextPassword = String(password ?? '');
  const nextUsername = cleanCaptureUsername(username, authProvider);
  const totp = normalizeCapturedTotp(rawTotp);
  if (!dek || !cachedData || (!nextPassword && !authProvider && !totp)) return;
  if (!captureAllowedForOrigin(cachedData, origin)) return;
  if (await assistSiteSnoozed(origin)) return;
  await ensureLoginCandidatesRestored();
  pruneLoginCandidates();
  loginCandidates[pendingId(origin, tabId)] = {
    origin,
    url,
    pageTitle: cleanCaptureTitle(pageTitle),
    username: nextUsername,
    password: nextPassword,
    tenant: cleanTenant(rawTenant),
    authProvider,
    totp,
    tabId,
    createdAt: Date.now(),
  };
  await saveLoginCandidates();
}

async function handleCaptureSuccessCheck(
  origin: string,
  url: string,
  signals: CaptureSuccessSignals,
  tabId?: number,
  pageTitle?: string,
): Promise<CapturePromptResponse | null> {
  await ensureRestored();
  if (!dek || !cachedData) return null;
  if (assistSiteMuted(cachedData, origin) || (await assistSiteSnoozed(origin))) return null;
  await ensureLoginCandidatesRestored();
  pruneLoginCandidates();
  const candidate =
    getLoginCandidateForContext(origin, tabId) ?? adoptIdpCandidateForOrigin(origin, tabId);
  if (!candidate) {
    await saveLoginCandidates();
    // 没有候选但已有未处理的捕获：登录后站点常立刻再跳转一次，建提示的那页
    // 随即销毁；在同源后续页面上把提示重新展示出来（直到保存或忽略）。
    return recentPendingPrompt(origin, tabId);
  }
  if (candidate.origin !== origin || getOrigin(url) !== origin) return null;
  const totp = normalizeCapturedTotp(signals.totp) || candidate.totp;
  if (!loginSuccessLooksLikely(candidate, url, signals)) {
    // 弹窗式 OAuth：回调页可能在授权弹窗里先建立待保存提示，发起页仍保留着
    // 自己的点击候选。优先接管同提供商的已完成提示，避免旧候选挡住回调后的重现。
    if (candidate.authProvider) {
      const completed = await recentPendingPrompt(origin, tabId);
      if (completed?.authProvider === candidate.authProvider) {
        delete loginCandidates[pendingId(candidate.origin, candidate.tabId)];
        await saveLoginCandidates();
        return completed;
      }
    }
    if (totp && signals.visiblePasswordFields === 0) {
      candidate.totp = totp;
      candidate.createdAt = Date.now();
    }
    await saveLoginCandidates();
    return null;
  }

  delete loginCandidates[pendingId(candidate.origin, candidate.tabId)];
  await saveLoginCandidates();
  return handleCaptureLogin(
    candidate.origin,
    candidate.url,
    candidate.username,
    candidate.password,
    candidate.tabId,
    {},
    candidate.pageTitle || pageTitle,
    totp,
    candidate.authProvider,
    candidate.tenant,
  );
}

/** IdP 授权流程里给站点标签页的成功检测窗口：授权 + 回跳可能耗时数十秒。 */
const OAUTH_ARM_WINDOW_MS = 150_000;

/**
 * 内容脚本报告了一次第三方登录授权页导航（如 accounts.google.com/o/oauth2/…）。
 * 解析出「provider 登录 clientOrigin」后为该站点建立登录候选；用户完成授权回到
 * 站点时，普通的 capture:successCheck 会把候选提升为保存/更新提示。
 * 与页面按钮点击识别互补：GIS iframe 按钮、纯图标按钮、shadow DOM 等点击探不到的
 * 场景都会走到这里；点击识别则兜住 Supabase / Firebase 之类整链 302、授权页
 * 不渲染文档的托管认证。
 */
async function handleOAuthNav(idpOrigin: string, url: string, tabId?: number): Promise<void> {
  const det = detectOAuthAuthorize(url);
  if (!det || det.idpOrigin !== idpOrigin) return;
  await ensureRestored();
  if (!dek || !cachedData) return;
  await ensureLoginCandidatesRestored();
  pruneLoginCandidates();

  const armOrigins = new Set<string>();

  // 链式流程（站点 → Auth0/Okta 等中转 → Google）：中转授权页此前已登记
  // 「站点 ← 中转」的候选；本次更深一跳把站点候选的登录方式升级为最终 IdP。
  for (const c of Object.values(loginCandidates)) {
    if (!c.viaIdp || !c.idpOrigin || c.idpOrigin !== det.clientOrigin) continue;
    c.authProvider = det.provider;
    c.username = providerAccountName(det.provider);
    c.createdAt = Date.now();
    armOrigins.add(c.origin);
  }

  if (captureAllowedForOrigin(cachedData, det.clientOrigin)) {
    const key = pendingId(det.clientOrigin, tabId);
    const existing = loginCandidates[key];
    if (existing && !existing.viaIdp) {
      // 同标签页已经从站点导航到了真实 IdP：保留原始 url / 标题用于展示，
      // 同时标记 viaIdp，让最终回到相同登录 URL 时也能确认“已经发生过授权回调”。
      if (!existing.authProvider && !existing.password) {
        existing.authProvider = det.provider;
        if (!existing.username) existing.username = providerAccountName(det.provider);
      }
      existing.viaIdp = true;
      existing.idpOrigin = det.idpOrigin;
      existing.createdAt = Date.now();
    } else {
      loginCandidates[key] = {
        origin: det.clientOrigin,
        url: `${det.clientOrigin}/`,
        username: providerAccountName(det.provider),
        password: '',
        authProvider: det.provider,
        tabId,
        createdAt: Date.now(),
        viaIdp: true,
        idpOrigin: det.idpOrigin,
      };
    }
    armOrigins.add(det.clientOrigin);
  }

  await saveLoginCandidates();
  if (armOrigins.size) await armCaptureChecksForOrigins(armOrigins, tabId);
}

/**
 * 通知发起登录的站点标签页延长成功检测窗口：弹窗式授权里站点页面不跳转，
 * 页面加载时自带的 7 秒窗口早已过期，需要后台推一把才能在授权完成后弹提示。
 */
async function armCaptureChecksForOrigins(origins: Iterable<string>, idpTabId?: number): Promise<void> {
  const tabIds = new Set<number>();
  for (const origin of origins) {
    const patterns = [`${origin}/*`];
    const site = registrableDomainOfOrigin(origin);
    if (site) patterns.push(`https://*.${site}/*`, `http://*.${site}/*`);
    for (const pattern of patterns) {
      try {
        for (const tab of await browser.tabs.query({ url: pattern })) {
          if (tab.id !== undefined && tab.id !== idpTabId) tabIds.add(tab.id);
        }
      } catch {
        /* url 过滤需要对应主机权限；拿不到就只能靠 opener 兜底 */
      }
    }
  }
  if (idpTabId !== undefined) {
    // 弹窗式授权窗口的 opener 就是发起登录的站点标签页。
    const tab = await browser.tabs.get(idpTabId).catch(() => null);
    if (tab?.openerTabId !== undefined && tab.openerTabId !== idpTabId) tabIds.add(tab.openerTabId);
  }
  await Promise.all(
    [...tabIds].map((id) =>
      browser.tabs
        .sendMessage(id, { type: 'capture:armSuccess', windowMs: OAUTH_ARM_WINDOW_MS })
        .catch(() => {}),
    ),
  );
}

function registrableDomainOfOrigin(origin: string): string {
  try {
    return registrableDomain(new URL(origin).hostname);
  } catch {
    return '';
  }
}

/**
 * successCheck 的来源与候选 origin 不完全一致时（redirect_uri 指向 passport.site.com、
 * 用户实际回到 www.site.com），把同主域的 viaIdp 候选改挂到实际回到的来源上。
 */
function adoptIdpCandidateForOrigin(origin: string, tabId?: number): LoginCaptureCandidate | null {
  const site = registrableDomainOfOrigin(origin);
  if (!site) return null;
  const found = Object.values(loginCandidates)
    .filter((c) => c.viaIdp && c.origin !== origin && registrableDomainOfOrigin(c.origin) === site)
    .sort((a, b) => b.createdAt - a.createdAt)[0];
  if (!found) return null;
  delete loginCandidates[pendingId(found.origin, found.tabId)];
  const adopted: LoginCaptureCandidate = {
    ...found,
    origin,
    url: `${origin}/`,
    tabId: tabId ?? found.tabId,
  };
  loginCandidates[pendingId(origin, adopted.tabId)] = adopted;
  return adopted;
}

/** 捕获提示建立后可在同源后续页面重新展示的时限。 */
const PENDING_REPROMPT_MS = 10 * 60_000;

async function recentPendingPrompt(
  origin: string,
  tabId?: number,
): Promise<CapturePromptResponse | null> {
  await ensurePendingRestored();
  const list = Object.values(pendingCaptures)
    .filter(
      (p) =>
        p.origin === origin &&
        !p.repromptMuted &&
        Date.now() - (p.createdAt ?? 0) < PENDING_REPROMPT_MS,
    )
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  const p = (tabId !== undefined ? list.find((x) => x.tabId === tabId) : undefined) ?? list[0];
  return p ? toPendingResponse(p) : null;
}

/**
 * 页面浮层被「关闭/稍后」后调用：捕获仍保留（扩展弹窗里还能保存），但不再随
 * 同源后续页面重新展示。内容脚本的本地关闭记忆在跳转时会丢失，必须由后台记住。
 */
async function muteRepromptPending(
  id?: string,
  origin?: string | null,
  tabId?: number,
): Promise<void> {
  await ensurePendingRestored();
  const p = await getPendingForContext(id, origin, tabId);
  if (!p?.id) return;
  if (origin && p.origin !== origin) return;
  pendingCaptures[p.id] = { ...p, repromptMuted: true };
  await browser.storage.session.set({ [PENDING_KEY]: pendingCaptures });
}

/** 从 URL/origin 取规范化 host（含非默认端口、小写、去 www.）；失败返回 null。 */
function hostOfUrl(u: string): string | null {
  return canonicalHost(u);
}

/** 一条链接涉及的所有规范化 host（主网址 + 更多网址）。 */
function linkHostsOf(link: PlatformLink): string[] {
  const out: string[] = [];
  for (const u of [link.url, ...(link.urls ?? [])]) {
    const h = hostOfUrl(u);
    if (h) out.push(h);
  }
  return out;
}

/** 当前所有「关闭了自动提示」的规范化 host：assistMutedOrigins ∪ autoAssist===false 的链接。用于锁定态镜像。 */
function mutedHostsFromData(data: VaultData): string[] {
  const out = new Set<string>();
  for (const o of data.settings.assistMutedOrigins ?? []) {
    const h = hostOfUrl(o);
    if (h) out.add(h);
  }
  for (const { link } of allLinks(data)) {
    if (link.autoAssist === false) for (const h of linkHostsOf(link)) out.add(h);
  }
  return [...out];
}

/** 该 origin 是否被静默（自动提示关闭）：命中 autoAssist===false 的链接，或在 assistMutedOrigins 里。按规范化 host 比对（忽略协议与 www.）。 */
function assistSiteMuted(data: VaultData, origin: string): boolean {
  const host = hostOfUrl(origin);
  if (!host) return false;
  if ((data.settings.assistMutedOrigins ?? []).some((o) => hostOfUrl(o) === host)) return true;
  return allLinks(data).some(
    ({ link }) => link.autoAssist === false && linkHostsOf(link).includes(host),
  );
}

/** 一次性迁移：旧 assistMutedOrigins 里能对应到链接的 → 设 link.autoAssist=false 并移出名单；对不上的留作孤儿。 */
function migrateAssistMuted(data: VaultData): boolean {
  const origins = data.settings.assistMutedOrigins;
  if (!origins || origins.length === 0) return false;
  const orphans: string[] = [];
  const seenOrphanHosts = new Set<string>();
  let changed = false;
  const now = Date.now();
  for (const o of origins) {
    const host = hostOfUrl(o);
    const hits = host
      ? allLinks(data).filter(({ link }) => linkHostsOf(link).includes(host))
      : [];
    if (hits.length > 0) {
      for (const { link, project } of hits) {
        if (link.autoAssist !== false) {
          link.autoAssist = false;
          link.updatedAt = now;
          project.updatedAt = Math.max(project.updatedAt, now);
          changed = true;
        }
      }
    } else if (!host || !seenOrphanHosts.has(host)) {
      if (host) seenOrphanHosts.add(host);
      orphans.push(o);
    } else {
      changed = true;
    }
  }
  if (orphans.length !== origins.length) {
    data.settings.assistMutedOrigins = orphans.length ? orphans : undefined;
    changed = true;
  }
  return changed;
}

/** 把锁定期间用户点击「此网站不再提示」暂存的站点合并进已解锁保险箱。 */
async function flushLockedMutedSites(data: VaultData): Promise<boolean> {
  try {
    const s = await browser.storage.local.get(LOCKED_MUTED_KEY);
    const queued = s[LOCKED_MUTED_KEY] as string[] | undefined;
    if (!Array.isArray(queued) || queued.length === 0) return false;
    let changed = false;
    for (const origin of queued) {
      if (applyMuteToVaultData(data, origin)) changed = true;
    }
    await browser.storage.local.remove(LOCKED_MUTED_KEY);
    return changed;
  } catch {
    return false;
  }
}

/** 就地把某 origin 写入保险箱的持久静默状态（命中链接则关同站全部链接的 autoAssist；未命中则记入 assistMutedOrigins）。 */
function applyMuteToVaultData(data: VaultData, origin: string): boolean {
  const host = hostOfUrl(origin);
  if (!host) return false;
  const now = Date.now();
  const hits = allLinks(data).filter(({ link }) => linkHostsOf(link).includes(host));
  let changed = false;
  if (hits.length > 0) {
    for (const { link, project } of hits) {
      if (link.autoAssist !== false) {
        link.autoAssist = false;
        link.updatedAt = now;
        project.updatedAt = Math.max(project.updatedAt, now);
        changed = true;
      }
    }
    // 已挂到链接上时，顺带把 assistMutedOrigins 里的同 host 孤儿清掉避免重复展示。
    const list = data.settings.assistMutedOrigins ?? [];
    const filtered = list.filter((o) => hostOfUrl(o) !== host);
    if (filtered.length !== list.length) {
      data.settings.assistMutedOrigins = filtered.length ? filtered : undefined;
      changed = true;
    }
    return changed;
  }
  const list = data.settings.assistMutedOrigins ?? [];
  if (!list.some((o) => hostOfUrl(o) === host)) {
    data.settings.assistMutedOrigins = [...list, origin];
    changed = true;
  }
  return changed;
}

/** 本会话「不再自动弹出」名单（storage.session，浏览器关闭即清；不写入 vault 静默名单）。 */
async function assistSiteSnoozed(origin: string): Promise<boolean> {
  try {
    const host = hostOfUrl(origin);
    const s = await browser.storage.session.get(SNOOZED_SESSION_KEY);
    const list = (s[SNOOZED_SESSION_KEY] as string[] | undefined) ?? [];
    return list.some((o) => o === origin || (host !== null && hostOfUrl(o) === host));
  } catch {
    return false;
  }
}

/** 把某站点加入本会话「不再自动弹出」名单：仅本浏览器会话内生效。 */
async function snoozeAssistSite(origin: string): Promise<void> {
  try {
    const host = hostOfUrl(origin);
    const s = await browser.storage.session.get(SNOOZED_SESSION_KEY);
    const list = (s[SNOOZED_SESSION_KEY] as string[] | undefined) ?? [];
    if (!list.some((o) => o === origin || (host !== null && hostOfUrl(o) === host))) {
      await browser.storage.session.set({ [SNOOZED_SESSION_KEY]: [...list, origin] });
    }
  } catch {
    /* session 写入失败不阻塞主流程 */
  }
}

/** 锁定时读 storage.local 镜像判断站点是否被静默（vault 设置此时不可读）。 */
async function assistSiteMutedWhileLocked(origin: string): Promise<boolean> {
  try {
    const host = hostOfUrl(origin);
    if (!host) return false;
    const s = await browser.storage.local.get(MUTED_MIRROR_KEY);
    const list = s[MUTED_MIRROR_KEY] as string[] | undefined;
    return Array.isArray(list) && list.some((entry) => entry === host || hostOfUrl(entry) === host);
  } catch {
    return false;
  }
}

async function syncMutedOriginsMirror(data: VaultData): Promise<void> {
  try {
    const list = mutedHostsFromData(data);
    if (list.length > 0) await browser.storage.local.set({ [MUTED_MIRROR_KEY]: list });
    else await browser.storage.local.remove(MUTED_MIRROR_KEY);
  } catch {
    /* 镜像失败只影响锁定态的静默判断，不阻塞保存 */
  }
}

function knownHostsFromData(data: VaultData): string[] {
  const out = new Set<string>();
  for (const proj of allWorkspaceProjects(data)) {
    for (const env of proj.environments) {
      for (const link of env.links) {
        if (link.accounts.length === 0) continue;
        for (const h of linkHostsOf(link)) out.add(h);
      }
    }
  }
  return [...out];
}

async function syncKnownHostsMirror(data: VaultData): Promise<void> {
  try {
    const list = knownHostsFromData(data);
    if (list.length > 0) await browser.storage.local.set({ [KNOWN_HOSTS_MIRROR_KEY]: list });
    else await browser.storage.local.remove(KNOWN_HOSTS_MIRROR_KEY);
  } catch {
    /* ignore */
  }
}

async function assistSiteKnownWhileLocked(origin: string): Promise<boolean> {
  try {
    const host = hostOfUrl(origin);
    if (!host) return false;
    const s = await browser.storage.local.get(KNOWN_HOSTS_MIRROR_KEY);
    const list = s[KNOWN_HOSTS_MIRROR_KEY] as string[] | undefined;
    return Array.isArray(list) && list.includes(host);
  } catch {
    return false;
  }
}

async function cancelLoginCandidate(origin: string, tabId?: number): Promise<void> {
  await ensureLoginCandidatesRestored();
  const exactKey = pendingId(origin, tabId);
  let changed = false;
  if (loginCandidates[exactKey]) {
    delete loginCandidates[exactKey];
    changed = true;
  }
  if (tabId !== undefined) {
    for (const [k, c] of Object.entries(loginCandidates)) {
      if (c.origin === origin && c.tabId === tabId) {
        delete loginCandidates[k];
        changed = true;
      }
    }
  }
  if (changed) await saveLoginCandidates();
}

/** 页面浮层点「此网站不再提示」：持久加入静默名单（含未收纳的陌生站点，且支持锁定时生效）并清掉同站候选与待处理捕获。 */
async function muteAssistSite(origin: string): Promise<void> {
  await ensureRestored();
  const host = hostOfUrl(origin);
  if (!dek || !cachedData) {
    // 锁定时也允许立刻静默：写入 storage.local 镜像和待合并队列，下次解锁自动同步进保险箱。
    if (host) {
      const s = await browser.storage.local.get([MUTED_MIRROR_KEY, LOCKED_MUTED_KEY]);
      const mirror = (s[MUTED_MIRROR_KEY] as string[] | undefined) ?? [];
      if (!mirror.includes(host)) {
        await browser.storage.local.set({ [MUTED_MIRROR_KEY]: [...mirror, host] });
      }
      const queued = (s[LOCKED_MUTED_KEY] as string[] | undefined) ?? [];
      if (!queued.some((o) => hostOfUrl(o) === host)) {
        await browser.storage.local.set({ [LOCKED_MUTED_KEY]: [...queued, origin] });
      }
    }
    return;
  }

  const data = structuredClone(cachedData);
  const changed = applyMuteToVaultData(data, origin);
  if (changed) {
    await persistData(data);
    scheduleAutoSync();
  }

  await ensureLoginCandidatesRestored();
  let candidatesChanged = false;
  for (const [key, c] of Object.entries(loginCandidates)) {
    if (c.origin === origin || (host !== null && hostOfUrl(c.origin) === host)) {
      delete loginCandidates[key];
      candidatesChanged = true;
    }
  }
  if (candidatesChanged) await saveLoginCandidates();
  await ensurePendingRestored();
  for (const p of Object.values(pendingCaptures)) {
    if (p.origin === origin || (host !== null && hostOfUrl(p.origin) === host)) {
      await clearPending(p.id);
    }
  }
}

function captureAllowedForOrigin(data: VaultData, origin: string): boolean {
  if (assistSiteMuted(data, origin)) return false;
  if (data.settings.webAssistAllSites === true) return true;
  // 任一工作区存了该站点的链接就允许捕获（支持 www. / http→https 等价识别，工作区只用于展示不隔离捕获）。
  const url = `${origin}/`;
  for (const proj of allWorkspaceProjects(data))
    for (const env of proj.environments)
      for (const link of env.links)
        if (linkMatchesCapture(link, url) !== null) return true;
  return false;
}

const CAPTURE_TIER_RANK: Record<CaptureLinkMatchTier, number> = {
  exact: 0,
  'same-origin': 1,
  'equivalent-host': 2,
};

function matchedCaptureLinks(data: VaultData, pageUrl: string) {
  const hits: Array<{
    tier: CaptureLinkMatchTier;
    proj: VaultData['projects'][number];
    env: VaultData['projects'][number]['environments'][number];
    link: PlatformLink;
  }> = [];
  for (const proj of allWorkspaceProjects(data))
    for (const env of proj.environments)
      for (const link of env.links) {
        const tier = linkMatchesCapture(link, pageUrl);
        if (tier) hits.push({ tier, proj, env, link });
      }
  hits.sort((a, b) => CAPTURE_TIER_RANK[a.tier] - CAPTURE_TIER_RANK[b.tier]);
  return hits;
}

function captureSaveTargets(data: VaultData, pageUrl: string): CaptureSaveTarget[] {
  // 跨全部工作区列出匹配当前网址的已有链接（按精确→同源→等价 host 排序），避免重复新建。
  return matchedCaptureLinks(data, pageUrl).map(({ proj, env, link }) => {
    const envKind = link.envKind ?? env.kind;
    return {
      projectId: proj.id,
      projectName: proj.name,
      envId: env.id,
      envName: envTagName(envKind, link.envName ?? env.name),
      linkId: link.id,
      linkName: link.name,
    };
  });
}

function captureProjectTargets(data: VaultData): NonNullable<CapturePending['projectTargets']> {
  // 列出所有工作区的项目（带 workspaceId），让捕获浮层能先选工作区再选项目。
  const out: NonNullable<CapturePending['projectTargets']> = [];
  for (const ws of data.workspaces ?? []) {
    for (const proj of ws.projects) {
      out.push({ projectId: proj.id, projectName: proj.name, workspaceId: ws.id, workspaceName: ws.name });
    }
  }
  if (out.length) return out;
  return workspaceScopedData(data).projects.map((proj) => ({ projectId: proj.id, projectName: proj.name }));
}

function cleanAuthProvider(provider?: string): string | undefined {
  const clean = (provider ?? '').replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, 40) : undefined;
}

function cleanTenant(tenant?: string): string | undefined {
  const clean = (tenant ?? '').replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, 80) : undefined;
}

function providerAccountName(provider?: string): string {
  return provider ? `${provider} 登录` : '第三方登录';
}

function cleanCaptureUsername(username: string, authProvider?: string): string {
  const clean = (username ?? '').replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, 120) : authProvider ? providerAccountName(authProvider) : '';
}

function cleanCaptureTitle(title?: string): string | undefined {
  const clean = (title ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return undefined;
  if (/^(登录|登陆|用户登录|login|sign in|signin)$/i.test(clean)) return undefined;
  return clean.slice(0, 80);
}

function normalizeCapturedTotp(raw?: string): string | undefined {
  const text = (raw ?? '').trim();
  if (!text) return undefined;
  const candidate = text.startsWith('otpauth://') ? text : text.replace(/[\s-]+/g, '');
  return parseTotp(candidate) ? candidate : undefined;
}

function captureLinkNameFrom(origin: string, url: string, pageTitle?: string): string {
  const title = cleanCaptureTitle(pageTitle);
  if (title) return title;
  try {
    return new URL(url).host || new URL(origin).host;
  } catch {
    try {
      return new URL(origin).host;
    } catch {
      return origin;
    }
  }
}

async function unregisterAssistScripts(): Promise<void> {
  await browser.scripting.unregisterContentScripts({ ids: ['capture'] }).catch(() => {});
  await browser.scripting.unregisterContentScripts({ ids: ['web-assist'] }).catch(() => {});
}

/**
 * 网页 JSON 自动格式化内容脚本：仅在设置开启 + 已授予 http(s) 全站权限时注册。
 * 与登录捕获脚本相互独立，用 update/register 而非每次先注销再注册，避免每次保存都短暂失效。
 */
async function registerJsonViewer(data: VaultData, granted: string[]): Promise<void> {
  try {
    const origins: string[] = [];
    if (data.settings.jsonViewerEnabled === true) {
      if (hasOriginPermission('https://*/*', granted)) origins.push('https://*/*');
      if (hasOriginPermission('http://*/*', granted)) origins.push('http://*/*');
    }
    const existing = await browser.scripting
      .getRegisteredContentScripts({ ids: ['json-viewer'] })
      .catch(() => []);
    const isRegistered = existing.some((s) => s.id === 'json-viewer');
    if (origins.length === 0) {
      if (isRegistered) {
        await browser.scripting.unregisterContentScripts({ ids: ['json-viewer'] }).catch(() => {});
      }
      return;
    }
    type CsDef = Parameters<typeof browser.scripting.registerContentScripts>[0][number];
    const def: CsDef = {
      id: 'json-viewer',
      js: ['json-viewer.js'],
      matches: origins,
      runAt: 'document_end',
    };
    if (isRegistered) await browser.scripting.updateContentScripts([def]);
    else await browser.scripting.registerContentScripts([def]);
  } catch (e) {
    console.warn('registerJsonViewer failed:', e);
  }
}

async function syncTranslatePrefsMirror(data: VaultData): Promise<void> {
  const prefs = toTranslatePublicPrefs(data.settings.translate);
  await browser.storage.local.set({ [TRANSLATE_PREFS_MIRROR_KEY]: prefs });
}

async function getTranslatePublicPrefs(): Promise<TranslatePublicPrefs> {
  await ensureRestored();
  if (cachedData) return toTranslatePublicPrefs(cachedData.settings.translate);
  const stored = await browser.storage.local.get(TRANSLATE_PREFS_MIRROR_KEY);
  const mirrored = stored[TRANSLATE_PREFS_MIRROR_KEY] as TranslatePublicPrefs | undefined;
  return mirrored ?? toTranslatePublicPrefs(undefined);
}

async function readMirroredTranslateSettings() {
  const p = await getTranslatePublicPrefs();
  return {
    enabled: p.enabled,
    provider: p.provider,
    displayMode: p.displayMode,
    bilingualStyle: p.bilingualStyle,
    targetLang: p.targetLang,
    nativeLang: p.nativeLang,
    foreignLang: p.foreignLang,
    inputTrigger: p.inputTrigger,
    floatingBall: p.floatingBall,
    selectionTranslate: p.selectionTranslate,
    imageTranslate: p.imageTranslate,
    fallbackFreeWhenLocked: p.fallbackFreeWhenLocked,
    mutedOrigins: p.mutedOrigins,
  };
}

async function muteTranslateOrigin(origin: string, muted: boolean): Promise<void> {
  await ensureRestored();
  if (cachedData && dek) {
    const next = structuredClone(cachedData);
    const tr = next.settings.translate ?? (next.settings.translate = {});
    const set = new Set(tr.mutedOrigins ?? []);
    if (muted) set.add(origin);
    else set.delete(origin);
    tr.mutedOrigins = [...set];
    await persistData(next);
    return;
  }
  const prefs = await getTranslatePublicPrefs();
  const set = new Set(prefs.mutedOrigins ?? []);
  if (muted) set.add(origin);
  else set.delete(origin);
  await browser.storage.local.set({
    [TRANSLATE_PREFS_MIRROR_KEY]: { ...prefs, mutedOrigins: [...set] },
  });
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const mime = blob.type || 'image/jpeg';
  return `data:${mime};base64,${toB64(bytes)}`;
}

async function encodeBitmapToJpeg(
  bitmap: ImageBitmap,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
  maxDim = 1400,
): Promise<{ dataUrl: string; width: number; height: number }> {
  const scale = Math.min(1, maxDim / Math.max(1, sw, sh));
  const outW = Math.max(1, Math.round(sw * scale));
  const outH = Math.max(1, Math.round(sh * scale));
  const canvas = new OffscreenCanvas(outW, outH);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法初始化离屏画布');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, outW, outH);
  ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, outW, outH);
  const jpegBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
  return { dataUrl: await blobToDataUrl(jpegBlob), width: outW, height: outH };
}

async function acquireImageForTranslate(
  msg: {
    dataUrl?: string;
    imageUrl?: string;
    width?: number;
    height?: number;
    cropRect?: { x: number; y: number; width: number; height: number; dpr?: number };
  },
  sender?: MsgSender,
): Promise<{ dataUrl: string; width?: number; height?: number }> {
  // 1. 内容脚本已提供干净的 dataUrl（同源/CORS 允许图片）
  if (msg.dataUrl && msg.dataUrl.startsWith('data:image/')) {
    return { dataUrl: msg.dataUrl, width: msg.width, height: msg.height };
  }

  // 2. 后台 SW 直接拉取远程图片并用 OffscreenCanvas 缩放到 OCR/视觉模型最佳尺寸
  if (msg.imageUrl && /^https?:\/\//i.test(msg.imageUrl)) {
    try {
      const r = await fetch(msg.imageUrl, { signal: AbortSignal.timeout(15_000) });
      if (r.ok) {
        const blob = await r.blob();
        if (blob.size > 0 && blob.type.startsWith('image/')) {
          if (typeof createImageBitmap === 'function' && typeof OffscreenCanvas === 'function') {
            const bmp = await createImageBitmap(blob);
            try {
              return await encodeBitmapToJpeg(bmp, 0, 0, bmp.width, bmp.height);
            } finally {
              bmp.close();
            }
          }
          return { dataUrl: await blobToDataUrl(blob), width: msg.width, height: msg.height };
        }
      }
    } catch {
      // 跨域鉴权或私仓签名失败时回退到可见标签页裁切截图
    }
  }

  // 3. 兜底：对当前可见标签页截图并按元素坐标精准裁切（100% 穿透跨域/鉴权/Blob 限制）
  if (msg.cropRect && msg.cropRect.width > 10 && msg.cropRect.height > 10) {
    const winId = sender?.tab?.windowId;
    const screenshotUrl = await browser.tabs.captureVisibleTab(winId as number, {
      format: 'jpeg',
      quality: 92,
    });
    if (screenshotUrl && typeof createImageBitmap === 'function' && typeof OffscreenCanvas === 'function') {
      const shotBlob = await (await fetch(screenshotUrl)).blob();
      const bmp = await createImageBitmap(shotBlob);
      try {
        const dpr = Math.max(1, Number(msg.cropRect.dpr || 1));
        const sx = Math.max(0, Math.min(bmp.width - 1, Math.round(msg.cropRect.x * dpr)));
        const sy = Math.max(0, Math.min(bmp.height - 1, Math.round(msg.cropRect.y * dpr)));
        const sw = Math.max(1, Math.min(bmp.width - sx, Math.round(msg.cropRect.width * dpr)));
        const sh = Math.max(1, Math.min(bmp.height - sy, Math.round(msg.cropRect.height * dpr)));
        return await encodeBitmapToJpeg(bmp, sx, sy, sw, sh);
      } finally {
        bmp.close();
      }
    }
  }

  throw new Error('无法读取该图片内容，请确认图片已加载完成或已授予该站点访问权限');
}

async function registerImmersiveTranslate(data: VaultData, granted: string[]): Promise<void> {
  try {
    if (typeof browser.scripting.getRegisteredContentScripts !== 'function') return;
    const tr = data.settings.translate;
    const shouldRegister =
      tr?.enabled === true ||
      tr?.selectionTranslate !== false ||
      tr?.imageTranslate !== false ||
      (tr?.inputTrigger !== undefined && tr.inputTrigger !== 'off');
    const origins: string[] = [];
    if (shouldRegister) {
      if (hasOriginPermission('https://*/*', granted)) origins.push('https://*/*');
      if (hasOriginPermission('http://*/*', granted)) origins.push('http://*/*');
    }
    const existing = await browser.scripting
      .getRegisteredContentScripts({ ids: ['immersive-translate'] })
      .catch(() => []);
    const isRegistered = existing.some((s) => s.id === 'immersive-translate');
    if (origins.length === 0) {
      if (isRegistered) {
        await browser.scripting
          .unregisterContentScripts({ ids: ['immersive-translate'] })
          .catch(() => {});
      }
      return;
    }
    type CsDef = Parameters<typeof browser.scripting.registerContentScripts>[0][number];
    const def: CsDef = {
      id: 'immersive-translate',
      js: ['immersive-translate.js'],
      matches: origins,
      runAt: 'document_idle',
    };
    if (isRegistered) await browser.scripting.updateContentScripts([def]);
    else await browser.scripting.registerContentScripts([def]);
  } catch (e) {
    console.warn('registerImmersiveTranslate failed:', e);
  }
}

async function triggerTabTranslate(
  explicitTabId: number | undefined,
  action: 'toggle' | 'bilingual' | 'replace' | 'restore' | 'selection' | 'image',
  selectionText?: string,
): Promise<void> {
  let tabId = explicitTabId;
  if (tabId === undefined) {
    const [active] = await browser.tabs.query({ active: true, currentWindow: true });
    tabId = active?.id;
  }
  if (tabId === undefined) return;

  // 若目标页面尚未注入沉浸式翻译脚本，利用 activeTab / 已授予的 host 权限按需注入
  await browser.scripting
    .executeScript({
      target: { tabId },
      files: ['/immersive-translate.js'],
    })
    .catch(() => {});

  await browser.tabs
    .sendMessage(tabId, {
      type: 'pem:translate-cmd',
      action,
      text: selectionText,
    })
    .catch(() => {});
}

function captureLinkName(p: CapturePending): string {
  return p.linkName || captureLinkNameFrom(p.origin, p.url, p.pageTitle);
}

function captureHostName(p: CapturePending): string {
  try {
    return new URL(p.url).host || new URL(p.origin).host;
  } catch {
    try {
      return new URL(p.origin).host;
    } catch {
      return p.origin;
    }
  }
}

/** 新建项目的默认名：网页标题里的站点名优先，取不到（无标题/纯「登录」类）退回 host。 */
function captureProjectName(p: CapturePending): string {
  return siteNameFromTitle(p.pageTitle) || captureHostName(p);
}

function loginSuccessLooksLikely(
  candidate: LoginCaptureCandidate,
  currentUrl: string,
  signals: CaptureSuccessSignals,
): boolean {
  const age = Date.now() - candidate.createdAt;
  if (age < 450) return false;
  if (age > LOGIN_CANDIDATE_TTL_MS) return false;
  if (signals.visiblePasswordFields > 0 || signals.filledPasswordFields > 0) return false;
  if (signals.hasLoginError && !signals.successHint) return false;
  if (normalizeCapturedTotp(signals.totp) && age >= 450) return true;

  const leftSubmitPage = normalizeCaptureUrl(candidate.url) !== normalizeCaptureUrl(currentUrl);

  if (candidate.viaIdp) {
    // 候选按 tab 隔离后，同一 tab 再从 client origin 发来 successCheck 就意味着
    // 已经从 IdP 回调；不会再被仍停在发起页的 opener 提前消费。
    if (signals.successHint) return true;
    return age >= 450 && signals.visibleOtpFields === 0;
  }

  if (candidate.authProvider) {
    // 第三方按钮通常在没有密码框的登录页上。不能沿用普通 SPA 的“等待 2.5 秒”
    // 兜底，否则授权窗口尚未完成就会弹保存；必须看到回调导航或明确的已登录信号。
    return signals.successHint || leftSubmitPage;
  }

  if (signals.successHint) return true;
  if (leftSubmitPage) return true;

  // SPA 登录弹窗常常原地消失；等一会儿且没有 OTP 步骤时再认为通过。
  return age >= 2_500 && signals.visibleOtpFields === 0;
}

function normalizeCaptureUrl(url: string): string {
  try {
    return new URL(url).toString();
  } catch {
    return url;
  }
}

function pruneLoginCandidates(): void {
  const cutoff = Date.now() - LOGIN_CANDIDATE_TTL_MS;
  for (const [id, c] of Object.entries(loginCandidates)) {
    if ((c.createdAt ?? 0) < cutoff) delete loginCandidates[id];
  }
}

function getLoginCandidateForContext(origin: string, tabId?: number): LoginCaptureCandidate | null {
  const id = pendingId(origin, tabId);
  if (loginCandidates[id]) return loginCandidates[id]!;
  const list = Object.values(loginCandidates)
    .filter((c) => c.origin === origin)
    .sort((a, b) => b.createdAt - a.createdAt);
  if (tabId !== undefined) {
    const sameTab = list.find((c) => c.tabId === tabId);
    if (sameTab) return sameTab;
    // OAuth 弹窗和发起页是两个 tab。跨 tab 取候选会让发起页在授权完成前
    // 消费弹窗候选；回调完成后应通过 pending 重现。普通密码登录仍保留旧的
    // 跨标签页兜底，兼容会另开结果页的非 OAuth 登录流程。
    return list.find((c) => !c.authProvider && !c.viaIdp) ?? null;
  }
  return list[0] ?? null;
}

async function ensureLoginCandidatesRestored(): Promise<void> {
  if (Object.keys(loginCandidates).length > 0) return;
  const s = await browser.storage.session.get(LOGIN_CANDIDATES_KEY);
  loginCandidates = (s[LOGIN_CANDIDATES_KEY] as Record<string, LoginCaptureCandidate> | undefined) ?? {};
}

async function saveLoginCandidates(): Promise<void> {
  pruneLoginCandidates();
  if (Object.keys(loginCandidates).length > 0) {
    await browser.storage.session.set({ [LOGIN_CANDIDATES_KEY]: loginCandidates });
  } else {
    await browser.storage.session.remove(LOGIN_CANDIDATES_KEY);
  }
}

/** 发回内容脚本用于展示保存/更新浮层的捕获提示载荷。 */
interface CapturePromptResponse {
  pending: true;
  id?: string;
  /** pendingId 按 tab+origin 复用；页面用 id+createdAt 区分「同一条提示」与「新捕获」 */
  createdAt?: number;
  kind: CapturePending['kind'];
  origin: string;
  username: string;
  accountId?: string;
  linkName?: string;
  authProvider?: string;
  updateCandidates?: CaptureUpdateCandidate[];
  saveTargets?: CaptureSaveTarget[];
  projectTargets?: NonNullable<CapturePending['projectTargets']>;
  workspaces?: CapturePending['workspaces'];
  activeWorkspaceId?: string;
  accountLabel?: string;
  targetLinkId?: string;
  totp?: string;
  tenant?: string;
  /** 新建项目的建议名：标题提取的站点名，取不到为 host（浮层占位与留空保存共用）。 */
  suggestedProjectName?: string;
}

function toPendingResponse(saved: CapturePending): CapturePromptResponse {
  return {
    pending: true,
    createdAt: saved.createdAt,
    kind: saved.kind,
    origin: saved.origin,
    username: saved.username,
    accountId: saved.accountId,
    linkName: saved.linkName,
    authProvider: saved.authProvider,
    id: saved.id,
    updateCandidates: saved.updateCandidates,
    saveTargets: saved.saveTargets,
    projectTargets: saved.projectTargets,
    workspaces: saved.workspaces,
    activeWorkspaceId: saved.activeWorkspaceId,
    accountLabel: saved.accountLabel,
    targetLinkId: saved.targetLinkId,
    totp: saved.totp,
    tenant: saved.tenant,
    suggestedProjectName: captureProjectName(saved),
  };
}

const PROVIDER_ALIASES: Record<string, string[]> = {
  google: ['google', '谷歌'],
  github: ['github'],
  microsoft: ['microsoft', '微软', 'azure', 'office'],
  apple: ['apple', '苹果'],
  gitlab: ['gitlab'],
  wechat: ['wechat', '微信'],
  dingtalk: ['dingtalk', '钉钉'],
  feishu: ['feishu', 'lark', '飞书'],
  twitter: ['twitter', '推特'],
  facebook: ['facebook', '脸书'],
};

function normUser(u?: string): string {
  return (u ?? '').trim().toLowerCase();
}

function normTenant(t?: string): string {
  return (t ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function isMaskedUsername(u: string): boolean {
  return /\*{2,}|•{2,}/.test(u);
}

/** 判断邮箱与邮箱前缀是否指同一账号（例如 alice@company.com 与 alice）。 */
function emailPrefixMatch(a?: string, b?: string): boolean {
  const ua = normUser(a);
  const ub = normUser(b);
  if (!ua || !ub || ua === ub) return false;
  const la = ua.includes('@') ? ua.split('@')[0]! : ua;
  const lb = ub.includes('@') ? ub.split('@')[0]! : ub;
  return Boolean(la) && la === lb && (ua.includes('@') !== ub.includes('@'));
}

function accountMatchesProvider(
  acc: { label?: string; username?: string; note?: string },
  authProvider: string,
): boolean {
  const key = authProvider.trim().toLowerCase();
  const terms = PROVIDER_ALIASES[key] ?? [key];
  const hay = [acc.label, acc.username, acc.note].filter(Boolean).join(' ').toLowerCase();
  return terms.some((term) => hay.includes(term));
}

async function handleCaptureLogin(
  origin: string,
  url: string,
  rawUsername: string,
  rawPassword: string,
  tabId?: number,
  opts: { allowUnknownOrigin?: boolean } = {},
  pageTitle?: string,
  rawTotp?: string,
  rawAuthProvider?: string,
  rawTenant?: string,
): Promise<CapturePromptResponse | null> {
  await ensureRestored();
  const authProvider = cleanAuthProvider(rawAuthProvider);
  const password = String(rawPassword ?? '');
  const username = cleanCaptureUsername(rawUsername, authProvider);
  const totp = normalizeCapturedTotp(rawTotp);
  const tenant = cleanTenant(rawTenant);
  if (!dek || !cachedData || (!password && !authProvider && !totp)) return null; // 锁定时忽略
  // 静默站点不弹保存/更新提示；popup 手动捕获（allowUnknownOrigin）是用户主动发起，不受限。
  if (
    !opts.allowUnknownOrigin &&
    (assistSiteMuted(cachedData, origin) || (await assistSiteSnoozed(origin)))
  ) {
    return null;
  }

  // 自动填充抑制：提交的密码与扩展刚在该页面填充的完全一致（用户没改动），
  // 就不弹保存/更新提示——用户名匹配交给页面启发式时常有误差（掩码手机号 / 租户框等），
  // 密码逐字节一致已足够说明「这就是保险箱里那条凭据」。手动捕获（popup 兜底）不受此限制。
  if (!opts.allowUnknownOrigin && password) {
    const auto = await getRecentAutoFill(origin, tabId);
    if (
      auto &&
      auto.password === password &&
      (!tenant || normTenant(auto.tenant) === normTenant(tenant))
    ) {
      await clearPending(undefined, origin, tabId);
      return null;
    }
  }

  let matchAccountId: string | undefined;
  let linkName: string | undefined;
  let exactSame = false;
  let matchedKnownLink = false;
  const updateCandidates: CaptureUpdateCandidate[] = [];
  const matchedLinks = matchedCaptureLinks(cachedData, url);
  const saveTargets = captureSaveTargets(cachedData, url);
  const projectTargets = captureProjectTargets(cachedData);
  const captureWorkspaces = (cachedData.workspaces ?? []).map((w) => ({ id: w.id, name: w.name }));
  const activeWorkspaceId = cachedData.activeWorkspaceId;
  const cleanPageTitle = cleanCaptureTitle(pageTitle);
  // 跨全部工作区识别已存账号（含 www. / http→https / path-prefix 登录页归并）：
  // 密码未变静默跳过、变更提示「更新」，避免识别不到已存网站导致重复保存。
  for (const { link } of matchedLinks) {
    matchedKnownLink = true;
    if (!linkName) linkName = link.name;
    for (const acc of link.accounts) {
      updateCandidates.push({
        accountId: acc.id,
        accountLabel: acc.label,
        username: acc.username,
        tenant: acc.tenant,
        linkName: link.name,
      });
      // 捕获到的租户与已存的不同才算变化；捕获不到租户（页面没这个字段）不算。
      const tenantSame = !tenant || normTenant(acc.tenant) === normTenant(tenant);
      const totpSame = !totp || acc.totp === totp;
      if (acc.username && username && normUser(acc.username) === normUser(username)) {
        if (!matchAccountId || acc.password === password) matchAccountId = acc.id;
        if (acc.password === password && totpSame && tenantSame) exactSame = true;
      } else if (
        !authProvider &&
        password &&
        acc.password === password &&
        totpSame &&
        tenantSame &&
        (!username || !acc.username || isMaskedUsername(username) || emailPrefixMatch(acc.username, username))
      ) {
        // 同站已有完全相同密码的账号，且本次捕获不到用户名 / 抓到掩码手机号 / 邮箱前缀差异：
        // 视为已存在且未变化，静默跳过避免重复弹窗。
        matchAccountId = acc.id;
        exactSame = true;
      } else if (authProvider && !acc.password && accountMatchesProvider(acc, authProvider)) {
        if (!matchAccountId) matchAccountId = acc.id;
        if (totpSame && tenantSame) exactSame = true;
      } else if (!authProvider && password && !acc.username && !username) {
        // 纯密码登录（页面和已存账号都没有用户名）：按链接归并到无用户名账号，
        // 否则每次登录都会提示「新建」，密码未变时也无法静默跳过。
        const same = acc.password === password && totpSame && tenantSame;
        if (same || !matchAccountId) matchAccountId = acc.id;
        if (same) exactSame = true;
      }
    }
  }
  // 单账号站点在两步登录/掩码页改密时（抓不到明文用户名），默认提示更新该唯一账号而非新建重复项。
  if (
    !matchAccountId &&
    !exactSame &&
    !authProvider &&
    password &&
    (!username || isMaskedUsername(username)) &&
    updateCandidates.length === 1
  ) {
    matchAccountId = updateCandidates[0]!.accountId;
  }
  if (!matchedKnownLink && cachedData.settings.webAssistAllSites !== true) {
    if (!opts.allowUnknownOrigin) return null; // 默认不捕获保险箱外的任意授权站点
  }
  if (exactSame) {
    await clearPending(undefined, origin, tabId);
    return null; // 已是最新，无需提示
  }
  const suggestedLinkName = linkName || captureLinkNameFrom(origin, url, cleanPageTitle);
  let pending: CapturePending;
  if (matchAccountId) {
    pending = {
      kind: 'update',
      origin,
      url,
      pageTitle: cleanPageTitle,
      username,
      password,
      tenant,
      authProvider,
      totp,
      tabId,
      accountId: matchAccountId,
      linkName: suggestedLinkName,
      accountLabel: authProvider ? providerAccountName(authProvider) : undefined,
      updateCandidates: updateCandidates.slice(0, 8),
      saveTargets,
      projectTargets,
    };
  } else {
    pending = {
      kind: 'new',
      origin,
      url,
      pageTitle: cleanPageTitle,
      username,
      password,
      tenant,
      authProvider,
      totp,
      tabId,
      linkName: suggestedLinkName,
      accountLabel: authProvider ? providerAccountName(authProvider) : undefined,
      updateCandidates: updateCandidates.slice(0, 8),
      saveTargets,
      projectTargets,
      workspaces: captureWorkspaces,
      activeWorkspaceId,
      targetLinkId: saveTargets[0]?.linkId,
    };
  }
  const saved = await savePending(pending);
  return toPendingResponse(saved);
}

async function applyCapture(
  id?: string,
  senderOrigin?: string | null,
  tabId?: number,
  updateAccountId?: string,
  edits: {
    username?: string;
    accountLabel?: string;
    tenant?: string;
    targetLinkId?: string;
    targetProjectId?: string;
    newProjectName?: string;
    targetWorkspaceId?: string;
  } = {},
): Promise<void> {
  await requireUnlocked();
  const p = await getPendingForContext(id, senderOrigin, tabId);
  if (!p) return;
  if (senderOrigin && p.origin !== senderOrigin) throw new Error('保存来源与当前网页不一致');
  const data = structuredClone(cachedData!);
  const targetAccountId = updateAccountId || (p.kind === 'update' ? p.accountId : undefined);
  const nextUsername = (edits.username ?? p.username).trim();
  const nextLabel = (edits.accountLabel ?? p.accountLabel ?? '').trim();
  // 浮层里显式编辑过租户（含清空）以编辑值为准；否则用页面捕获值。
  const nextTenant = edits.tenant !== undefined ? cleanTenant(edits.tenant) : undefined;
  if (
    updateAccountId &&
    updateAccountId !== p.accountId &&
    !(p.updateCandidates ?? []).some((c) => c.accountId === updateAccountId)
  ) {
    throw new Error('该账号不是本次登录捕获的更新候选');
  }

  if (targetAccountId) {
    let updated = false;
    // 跨全部工作区查找要更新的账号（更新候选可能来自非当前工作区）。
    for (const proj of allWorkspaceProjects(data))
      for (const env of proj.environments)
        for (const link of env.links)
          for (const acc of link.accounts)
            if (acc.id === targetAccountId) {
              if (nextUsername) acc.username = nextUsername;
              if (nextLabel) acc.label = nextLabel;
              if (p.totp) acc.totp = p.totp;
              if (edits.tenant !== undefined) acc.tenant = nextTenant;
              else if (p.tenant) acc.tenant = p.tenant;
              if (p.password || !p.authProvider) acc.password = p.password;
              acc.updatedAt = Date.now();
              updated = true;
            }
    if (!updated) throw new Error('找不到要更新的账号');
  } else {
    let target: PlatformLink | null = null;
    let targetProject: VaultData['projects'][number] | null = null;
    let targetEnv: VaultData['projects'][number]['environments'][number] | null = null;
    if (edits.targetLinkId || (!edits.targetProjectId && edits.newProjectName === undefined && p.targetLinkId)) {
      const targetLinkId = edits.targetLinkId || p.targetLinkId;
      for (const proj of allWorkspaceProjects(data))
        for (const env of proj.environments)
          for (const link of env.links)
            if (link.id === targetLinkId && linkMatchesCapture(link, p.url) !== null) {
              target = link;
              targetProject = proj;
              targetEnv = env;
            }
      if (!target) throw new Error('找不到要保存到的链接');
    }
    if (!target && !edits.targetProjectId && edits.newProjectName === undefined) {
      const hit = matchedCaptureLinks(data, p.url)[0];
      if (hit) {
        target = hit.link;
        targetProject = hit.proj;
        targetEnv = hit.env;
      }
    }

    if (!target && (edits.targetProjectId || edits.newProjectName !== undefined)) {
      // 保存到用户选中的工作区：非当前激活工作区则指向该工作区的 projects 数组。
      const targetProjects =
        edits.targetWorkspaceId && edits.targetWorkspaceId !== data.activeWorkspaceId
          ? (data.workspaces?.find((w) => w.id === edits.targetWorkspaceId)?.projects ?? data.projects)
          : data.projects;
      if (edits.targetProjectId) {
        targetProject = targetProjects.find((proj) => proj.id === edits.targetProjectId) ?? null;
        if (!targetProject) throw new Error('找不到要保存到的项目');
      } else {
        targetProject = newProject({ name: edits.newProjectName?.trim() || captureProjectName(p) });
        targetProjects.push(targetProject);
      }

      targetEnv =
        targetProject.environments.find((env) => env.name === envTagName(env.kind, undefined)) ??
        targetProject.environments[0] ??
        null;
      if (!targetEnv) {
        targetEnv = newEnvironment({ name: envTagName('other', undefined), kind: 'other' });
        targetProject.environments.push(targetEnv);
      }

      target = newLink({
        name: captureLinkName(p),
        envKind: targetEnv.kind,
        envName: envTagName(targetEnv.kind, targetEnv.name),
        url: p.url || p.origin,
      });
      targetEnv.links.push(target);
    }

    if (!target) throw new Error('请选择保存项目或新建项目');
    const now = Date.now();
    const resolvedTenant = edits.tenant !== undefined ? nextTenant : p.tenant;
    // 防重复落库：若目标链接下已存在同用户名（同租户）或同第三方登录账号，原地更新而非再 push 一条重复项。
    const duplicate = target.accounts.find((acc) => {
      const sameTenant =
        !resolvedTenant || !acc.tenant || normTenant(acc.tenant) === normTenant(resolvedTenant);
      if (nextUsername && acc.username && normUser(acc.username) === normUser(nextUsername)) {
        return sameTenant;
      }
      if (!nextUsername && !acc.username && acc.password === p.password) {
        return sameTenant;
      }
      if (p.authProvider && !acc.password && accountMatchesProvider(acc, p.authProvider)) {
        return sameTenant;
      }
      return false;
    });
    if (duplicate) {
      if (nextUsername) duplicate.username = nextUsername;
      if (nextLabel) duplicate.label = nextLabel;
      if (p.totp) duplicate.totp = p.totp;
      if (resolvedTenant !== undefined) duplicate.tenant = resolvedTenant;
      if (p.password || !p.authProvider) duplicate.password = p.password;
      duplicate.updatedAt = now;
    } else {
      target.accounts.push(
        newAccount({
          label: nextLabel,
          username: nextUsername,
          password: p.password,
          tenant: resolvedTenant,
          totp: p.totp,
        }),
      );
    }
    // 若是通过 www. 等价域或 http→https 归并进已有同源模式链接，自动把新的 https origin 加入更多网址，
    // 这样下次访问该地址时网页自动填充也能直接命中。
    if (
      (!target.matchMode || target.matchMode === 'origin') &&
      p.origin.startsWith('https://') &&
      !linkMatchesUrl(target, p.url)
    ) {
      const existingUrls = linkUrls(target);
      if (!existingUrls.some((u) => getOrigin(u) === p.origin)) {
        target.urls = [...(target.urls ?? []), p.origin];
      }
    }
    target.updatedAt = now;
    if (targetEnv) targetEnv.updatedAt = now;
    if (targetProject) targetProject.updatedAt = now;
  }

  await persistData(data);
  scheduleAutoSync();
  await clearPending(p.id);
}

async function savePending(p: CapturePending): Promise<CapturePending> {
  const id = p.id ?? pendingId(p.origin, p.tabId);
  const next = { ...p, id, createdAt: Date.now() };
  pendingCaptures[id] = next;
  await browser.storage.session.set({ [PENDING_KEY]: pendingCaptures });
  browser.action.setBadgeText({ text: '1' }).catch(() => {});
  browser.action.setBadgeBackgroundColor?.({ color: '#e11d48' }).catch(() => {});
  return next;
}

async function clearPending(id?: string, origin?: string | null, tabId?: number): Promise<void> {
  await ensurePendingRestored();
  const p = await getPendingForContext(id, origin, tabId);
  if (!p?.id) return;
  delete pendingCaptures[p.id];
  if (Object.keys(pendingCaptures).length > 0) {
    await browser.storage.session.set({ [PENDING_KEY]: pendingCaptures });
    browser.action.setBadgeText({ text: String(Math.min(9, Object.keys(pendingCaptures).length)) }).catch(() => {});
  } else {
    await browser.storage.session.remove(PENDING_KEY);
    browser.action.setBadgeText({ text: '' }).catch(() => {});
  }
}

async function getPending(id?: string): Promise<CapturePending | null> {
  await ensurePendingRestored();
  if (id) return pendingCaptures[id] ?? null;
  return latestPending();
}

async function getPendingForContext(
  id?: string,
  origin?: string | null,
  tabId?: number,
): Promise<CapturePending | null> {
  await ensurePendingRestored();
  if (id && pendingCaptures[id]) return pendingCaptures[id];
  const list = Object.values(pendingCaptures).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  if (origin && tabId !== undefined) {
    const exact = list.find((p) => p.origin === origin && p.tabId === tabId);
    if (exact) return exact;
  }
  if (origin) {
    const sameOrigin = list.find((p) => p.origin === origin);
    if (sameOrigin) return sameOrigin;
  }
  return list[0] ?? null;
}

function pendingId(origin: string, tabId?: number): string {
  return `${tabId ?? 'tab'}:${origin}`;
}

function latestPending(): CapturePending | null {
  const list = Object.values(pendingCaptures);
  if (list.length === 0) return null;
  return list.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0] ?? null;
}

async function ensurePendingRestored(): Promise<void> {
  if (Object.keys(pendingCaptures).length > 0) return;
  const s = await browser.storage.session.get(PENDING_KEY);
  const stored = s[PENDING_KEY] as Record<string, CapturePending> | CapturePending | undefined;
  if (!stored) return;
  if ('origin' in stored) {
    const legacy = stored as CapturePending;
    pendingCaptures = { [legacy.id ?? pendingId(legacy.origin, legacy.tabId)]: legacy };
  } else {
    pendingCaptures = stored;
  }
}

async function openCaptureEditor(
  id?: string,
  origin?: string | null,
  tabId?: number,
): Promise<void> {
  const p = await getPendingForContext(id, origin, tabId);
  if (!p) throw new Error('没有可编辑的登录捕获');
  const url =
    browser.runtime.getURL('/options.html') +
    `?capturePending=${encodeURIComponent(p.id ?? '')}`;
  await browser.tabs.create({ url });
}

/** 打开链接 -> 等加载完成 -> 校验最终 origin 与链接一致 -> 注入填充（可选自动提交）。 */
async function openAndFill(
  url: string,
  username: string,
  password: string,
  submit: boolean,
  tenant?: string,
  accountId?: string,
): Promise<{ filled: boolean; reason?: string }> {
  const targetOrigin = getOrigin(url);
  if (!targetOrigin) throw new Error('链接地址不合法');
  const tab = await browser.tabs.create({ url });
  const tabId = tab.id;
  if (tabId === undefined) throw new Error('无法打开标签页');

  await waitForTabComplete(tabId, 20_000);

  // 防重定向到别处后误填：以页面最终 origin 为准再校验一次。
  const finalTab = await browser.tabs.get(tabId);
  if (!finalTab.url || getOrigin(finalTab.url) !== targetOrigin) {
    return { filled: false, reason: '页面最终地址与链接不一致，已阻止填充' };
  }

  const result = await injectCredentialFill(tabId, username, password, submit, url, tenant, accountId);
  if (result.ok === false) return { filled: false, reason: result.reason ?? '未能填充' };
  return { filled: true, reason: result.submitSkipped ? result.reason : undefined };
}

function waitForTabComplete(tabId: number, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      browser.tabs.onUpdated.removeListener(onUpdated);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('页面加载超时'));
    }, timeoutMs);
    const onUpdated = (id: number, info: { status?: string }) => {
      if (id === tabId && info.status === 'complete') {
        cleanup();
        resolve();
      }
    };
    browser.tabs.onUpdated.addListener(onUpdated);
  });
}

// --------------------------- 剪贴板清空 ---------------------------

async function scheduleClipboardClear(clearMs: number): Promise<void> {
  const delay = Math.min(Math.max(Math.floor(clearMs) || 0, 0), 5 * 60_000);
  if (delay <= 0) return;
  await ensureClipboardOffscreen();
  // 计时与清空都交给 offscreen 文档：它不像 service worker 那样会被约 30 秒空闲回收，
  // 即使 SW 在此期间被终止，到点后仍会可靠地清空剪贴板（替代 SW 内不可靠的 setTimeout）。
  await browser.runtime.sendMessage({ type: 'offscreen:clearAfter', delayMs: delay });
}

async function ensureClipboardOffscreen(): Promise<void> {
  const offscreen = (browser as unknown as { offscreen?: OffscreenApi }).offscreen;
  if (!offscreen) throw new Error('当前浏览器不支持 offscreen document');
  if (clipboardOffscreenReady || (await hasClipboardOffscreen())) {
    clipboardOffscreenReady = true;
    return;
  }
  try {
    await offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['CLIPBOARD'],
      justification: 'Clear copied credentials from the clipboard after a short delay.',
    });
  } catch (e) {
    if (!/single offscreen|only.*offscreen/i.test(String(e))) throw e;
  }
  clipboardOffscreenReady = true;
}

async function hasClipboardOffscreen(): Promise<boolean> {
  const runtime = browser.runtime as unknown as RuntimeWithContexts;
  if (!runtime.getContexts) return false;
  const contexts = await runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
  });
  return contexts.length > 0;
}

interface OffscreenApi {
  createDocument(opts: {
    url: string;
    reasons: string[];
    justification: string;
  }): Promise<void>;
}

interface RuntimeWithContexts {
  getContexts?: (opts: {
    contextTypes: string[];
    documentUrls?: string[];
  }) => Promise<unknown[]>;
}

// --------------------------- 状态 / 锁 ---------------------------

async function getStatus(): Promise<VaultStatus> {
  const enc = await vaultBackend.load();
  await ensureRestored();
  return {
    initialized: enc !== null,
    locked: dek === null,
    autoLockMinutes,
    hasBiometric: (enc?.bioEnrollments?.length ?? 0) > 0,
    syncEnabled: (cachedData?.settings.syncTargets ?? []).some((t) => t.enabled),
  };
}

async function setUnlocked(d: Uint8Array, data: VaultData): Promise<void> {
  dek = d;
  cachedData = data;
  foreignVaultPasswords = [];
  cachedSettingsFingerprint = settingsFingerprint(data.settings);
  autoLockMinutes = data.settings.autoLockMinutes ?? 15;
  await browser.storage.session.set({ [SESSION_DEK]: toB64(d) });
  applyAutoLock();
  // 一次性迁移旧的单一自托管同步配置 → syncTargets。
  let changed = migrateSyncSettings(data);
  changed = normalizeVaultData(data) || changed;
  changed = migrateAssistMuted(data) || changed;
  changed = (await flushLockedMutedSites(data)) || changed;
  if (changed) await persistData(data);
  await registerCaptureForData(data);
  void wakeOpenAssistTabs(data);
}

/** 解锁后立即唤醒已打开且已获授权的匹配标签页，使当前已停留的登录页无需刷新即可弹出填充建议。 */
async function wakeOpenAssistTabs(data: VaultData): Promise<void> {
  try {
    const assistEnabled =
      data.settings.webAssist !== false || data.settings.webAssistAllSites === true;
    if (!assistEnabled) return;
    const perms = await browser.permissions.getAll();
    const granted = perms.origins ?? [];
    const knownOrigins = new Set<string>();
    for (const proj of allWorkspaceProjects(data)) {
      for (const env of proj.environments) {
        for (const link of env.links) {
          for (const u of linkUrls(link)) {
            const o = getOrigin(u);
            if (o) knownOrigins.add(o);
          }
        }
      }
    }
    const tabs = await browser.tabs.query({});
    for (const t of tabs) {
      if (t.id === undefined || !t.url) continue;
      const origin = getOrigin(t.url);
      if (!origin) continue;
      if (!data.settings.webAssistAllSites && !knownOrigins.has(origin)) continue;
      if (!hasOriginPermission(`${origin}/*`, granted)) continue;
      browser.scripting
        .executeScript({
          target: { tabId: t.id },
          files: ['/web-assist.js'],
        })
        .catch(() => {});
    }
  } catch {
    /* ignore */
  }
}

/** 重新加密并持久化数据；更新内存缓存。 */
async function persistData(
  data: VaultData,
  opts: { adoptActiveWorkspace?: boolean } = {},
): Promise<void> {
  const enc = await vaultBackend.load();
  if (!enc) throw new Error('保险箱不存在');
  // 先按发送方视角把根字段写回它编辑的那个工作区。
  commitWorkspaceDraft(data);
  // activeWorkspaceId 是设备本地 UI 状态：普通保存沿用后台当前值，只有显式声明工作区
  // 切换的保存（adoptActiveWorkspace）才允许改。否则 popup / 其它标签页 / 异步回调里
  // 持有旧快照的一次普通保存，就会把用户刚切换的工作区悄悄拉回去。
  if (!opts.adoptActiveWorkspace) {
    preserveActiveWorkspace(data, cachedData?.activeWorkspaceId);
  }
  normalizeVaultData(data);
  stampSettingsIfChanged(data);
  await vaultBackend.save(await reencryptData(enc, data, dek!));
  cachedData = data;
  cachedSettingsFingerprint = settingsFingerprint(data.settings);
  autoLockMinutes = data.settings.autoLockMinutes ?? 15;
  applyAutoLock();
  await registerCaptureForData(data);
}

function lock(): void {
  dek = null;
  cachedData = null;
  foreignVaultPasswords = [];
  cachedSettingsFingerprint = null;
  pendingCaptures = {};
  loginCandidates = {};
  recentAutoFills = {};
  browser.storage.session.remove(SESSION_DEK).catch(() => {});
  browser.storage.session.remove(PENDING_KEY).catch(() => {});
  browser.storage.session.remove(LOGIN_CANDIDATES_KEY).catch(() => {});
  browser.storage.session.remove(AUTO_FILLS_KEY).catch(() => {});
  browser.action.setBadgeText({ text: '' }).catch(() => {});
  registerCaptureForData(null).catch(() => {});
}

async function ensureRestored(): Promise<void> {
  if (dek) return;
  const s = await browser.storage.session.get(SESSION_DEK);
  const b64 = s[SESSION_DEK] as string | undefined;
  if (!b64) return;
  const restored = fromB64(b64);
  const enc = await vaultBackend.load();
  if (!enc) return;
  try {
    cachedData = await decryptVaultData(enc, restored);
  } catch {
    await browser.storage.session.remove(SESSION_DEK);
    return;
  }
  dek = restored;
  cachedSettingsFingerprint = settingsFingerprint(cachedData.settings);
  autoLockMinutes = cachedData.settings.autoLockMinutes ?? 15;
  applyAutoLock();
  let changed = migrateSyncSettings(cachedData);
  changed = normalizeVaultData(cachedData) || changed;
  changed = (await flushLockedMutedSites(cachedData)) || changed;
  if (changed) await persistData(cachedData);
}

async function requireUnlocked(): Promise<void> {
  await ensureRestored();
  if (!dek || !cachedData) throw new Error(VAULT_LOCKED_MSG);
}

async function requireData(): Promise<VaultData> {
  await requireUnlocked();
  return cachedData!;
}

function applyAutoLock(): void {
  if (autoLockMinutes > 0) {
    browser.idle.setDetectionInterval(Math.max(15, autoLockMinutes * 60));
  }
}

function settingsFingerprint(settings: VaultSettings): string {
  // 与自动同步触发同一套字段口径：设备本地的引导/备份提醒状态不顶高 settings.updatedAt，
  // 避免这台设备因此在多端合并里整体赢走 settings、抹掉别处配置的集成（如 CNB 令牌）。
  return settingsStampFingerprint(settings);
}

function stampSettingsIfChanged(data: VaultData): void {
  const next = settingsFingerprint(data.settings);
  if (cachedSettingsFingerprint !== null && cachedSettingsFingerprint !== next) {
    data.settings.updatedAt = Date.now();
  }
}

async function adoptSyncedVault(enc: NonNullable<Awaited<ReturnType<typeof vaultBackend.load>>>): Promise<void> {
  await vaultBackend.save(enc);
  cachedData = await decryptVaultData(enc, dek!);
  cachedSettingsFingerprint = settingsFingerprint(cachedData.settings);
  autoLockMinutes = cachedData.settings.autoLockMinutes ?? 15;
  applyAutoLock();
  if (normalizeVaultData(cachedData)) {
    await persistData(cachedData);
    return;
  }
  await registerCaptureForData(cachedData);
}

// --------------------------- 同步辅助 ---------------------------

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// 旧版单一自托管状态：仅 vault:adopt 仍写入，迁移后由 ensureRestored/getStatus 接管。
async function saveSyncState(s: SyncState): Promise<void> {
  await browser.storage.local.set({ [SYNC_STATE_KEY]: s });
}

async function loadSyncMap(): Promise<SyncStateMap> {
  const r = await browser.storage.local.get(SYNC_MAP_KEY);
  return (r[SYNC_MAP_KEY] as SyncStateMap | undefined) ?? {};
}

async function setTargetState(
  id: string,
  patch: Partial<SyncStateMap[string]>,
): Promise<void> {
  const map = await loadSyncMap();
  map[id] = { ...map[id], ...patch };
  await browser.storage.local.set({ [SYNC_MAP_KEY]: map });
}

async function removeTargetState(id: string): Promise<void> {
  const map = await loadSyncMap();
  delete map[id];
  await browser.storage.local.set({ [SYNC_MAP_KEY]: map });
}

async function listTargetViews(): Promise<SyncTargetView[]> {
  const targets = cachedData?.settings.syncTargets ?? [];
  const map = await loadSyncMap();
  return targets.map((t) => toTargetView(t, map));
}

function findTarget(id: string): SyncTarget {
  const t = cachedData?.settings.syncTargets?.find((x) => x.id === id);
  if (!t) throw new Error('找不到该同步目标');
  return t;
}

const SECRET_FIELDS = ['token', 'password', 'refreshToken', 'clientSecret', 'did'] as const;

/** 编辑保存时，UI 留空的密钥字段沿用旧值（避免每次编辑都要重输令牌）。 */
function mergeTargetSecrets(prev: SyncTarget, next: SyncTarget): SyncTarget {
  const merged = { ...next } as unknown as Record<string, unknown>;
  const old = prev as unknown as Record<string, unknown>;
  // 切到 Chrome 原生授权的 Google Drive 目标不再保留旧的自定义 clientSecret / refreshToken
  if (next.type === 'google-drive' && next.authMode === 'chrome') {
    delete merged.clientSecret;
    delete merged.refreshToken;
    return merged as unknown as SyncTarget;
  }
  for (const f of SECRET_FIELDS) {
    if (f in merged && !merged[f] && old[f]) merged[f] = old[f];
  }
  return merged as unknown as SyncTarget;
}

/**
 * 对单个目标做双向合并同步。
 * - 异库未带密码 → 返回 {foreign:true} 供 UI 索要密码。
 * - 新目标首次同步且远端为空且未确认 → 返回 {emptyRemote:true} 供 UI 确认建立首次副本
 *   （避免本想拉取却把本地静默推到空路径）。两者都不写 lastError。
 */
async function runTargetSync(
  target: SyncTarget,
  opts: { foreignPassword?: string; confirmFirstPush?: boolean },
): Promise<{ foreign?: boolean; emptyRemote?: boolean }> {
  await requireUnlocked();
  const enc = await vaultBackend.load();
  if (!enc) throw new Error('保险箱不存在');
  const map = await loadSyncMap();
  const established = Boolean(map[target.id]?.remoteTag || map[target.id]?.lastSyncAt);
  try {
    const out = await syncWithProvider(providerFor(target), enc, dek!, {
      foreignPassword: opts.foreignPassword,
      foreignPasswords: syncForeignPasswordCandidates(opts.foreignPassword),
      guardEmptyPush: !established,
      confirmEmptyPush: opts.confirmFirstPush,
    });
    rememberForeignPassword(opts.foreignPassword);
    if (out.mergedEncrypted) {
      await adoptSyncedVault(out.mergedEncrypted);
    }
    await setTargetState(target.id, {
      lastSyncAt: Date.now(),
      remoteTag: out.tag,
      lastError: undefined,
    });
    return {};
  } catch (e) {
    if (e instanceof SyncEngineError && e.code === 'foreign_vault') return { foreign: true };
    if (e instanceof SyncEngineError && e.code === 'empty_remote') return { emptyRemote: true };
    await setTargetState(target.id, { lastError: errMsg(e) });
    throw e;
  }
}

function syncForeignPasswordCandidates(explicit?: string): string[] {
  const skip = explicit;
  return [...new Set(foreignVaultPasswords)]
    .map((p) => p ?? '')
    .filter((p) => p && p !== skip);
}

function rememberForeignPassword(password?: string): void {
  const pw = password;
  if (!pw || foreignVaultPasswords.includes(pw)) return;
  foreignVaultPasswords = [pw, ...foreignVaultPasswords].slice(0, 5);
}

/** 同步所有启用的目标；任一目标失败则抛出（汇总错误信息）。异库目标在此跳过并计入错误。 */
async function syncAllEnabled(): Promise<void> {
  await requireUnlocked();
  const targets = (cachedData?.settings.syncTargets ?? []).filter((t) => t.enabled);
  const errors: string[] = [];
  for (const t of targets) {
    try {
      const r = await runTargetSync(t, {});
      if (r.foreign) errors.push(`${t.label}：检测到另一个保险箱，请在设置里输入其主密码后同步`);
      if (r.emptyRemote)
        errors.push(`${t.label}：远端为空，请在该目标上点「双向同步」确认建立首次副本`);
    } catch (e) {
      errors.push(`${t.label}：${errMsg(e)}`);
    }
  }
  if (errors.length) throw new Error(errors.join('；'));
}

/** 本地保存后延迟自动同步（合并多次连续修改，失败只记录不打断）。 */
function scheduleAutoSync(): void {
  if (cachedData?.settings.syncAuto === false) return; // 用户关闭了「修改后自动同步」
  const targets = (cachedData?.settings.syncTargets ?? []).filter((t) => t.enabled);
  if (!targets.length) return;
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    void (async () => {
      for (const t of targets) {
        await runTargetSync(t, {}).catch(() => {
          /* runTargetSync 已记录 lastError，自动同步不打断 */
        });
      }
    })();
  }, 2500);
}
