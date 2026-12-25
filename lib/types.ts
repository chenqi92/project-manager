import type { ApiCollection, ApiEnvironment, ApiKeyValue } from './api-types';
import type { TranslateSettings } from './translate-providers';

// ---------------------------------------------------------------------------
// 数据模型：项目 → 环境 → 平台/链接 → 多个账号
// ---------------------------------------------------------------------------

export type CustomFieldType =
  | 'text'
  | 'url'
  | 'email'
  | 'address'
  | 'date'
  | 'otp'
  | 'password'
  | 'phone'
  | 'login'
  | 'file';

/** 类似 1Password 的自定义字段：用于保存链接或账号的补充信息。 */
export interface CustomField {
  id: string;
  type: CustomFieldType;
  label: string;
  value: string;
  /** 敏感字段默认在列表里遮蔽；password/otp 默认视为敏感。 */
  sensitive?: boolean;
}

export interface Account {
  id: string;
  /** 账号备注名，例如「管理员」「测试账号 A」，用于一个链接下区分多个账号 */
  label: string;
  username: string;
  password: string;
  /** 租户 / 企业 / 域：多租户系统登录页在用户名之外的第三个字段（可选） */
  tenant?: string;
  note?: string;
  /** TOTP 两步验证：base32 密钥或 otpauth:// URI */
  totp?: string;
  /** 账号级补充字段，如恢复码、手机号、登录方式、备用邮箱等 */
  customFields?: CustomField[];
  createdAt: number;
  updatedAt: number;
}

/** 一个 Git 仓库地址（可选指定分支） */
export interface GitRepo {
  id: string;
  /** 克隆地址（https / ssh 均可） */
  url: string;
  /** 指定分支（可选） */
  branch?: string;
  /** 备注（可选），如「后端」「前端」 */
  label?: string;
}

export type EnvKind = 'dev' | 'test' | 'staging' | 'prod' | 'other';
export type LinkMatchMode = 'origin' | 'path-prefix' | 'exact-url';

/** 环境下的一个平台 / 入口链接（如「管理后台」「API 控制台」） */
export interface PlatformLink {
  id: string;
  name: string;
  /** 新版语义：环境作为链接标签保存；旧版环境容器仍保留用于兼容与移动。 */
  envKind?: EnvKind;
  envName?: string;
  /** 主网址 */
  url: string;
  /** 额外网址（同一平台的多区域/多域名）；匹配填充时主+额外都会比对 */
  urls?: string[];
  /** 当前页自动匹配策略；缺省为 origin，兼容旧数据。 */
  matchMode?: LinkMatchMode;
  /** 网页助手自动提示：缺省 / true = 在该链接匹配的网站自动弹登录/保存提示；false = 关闭（不影响 popup 手动填充）。 */
  autoAssist?: boolean;
  /** 关联的 Git 仓库（可一个或多个） */
  gitRepos?: GitRepo[];
  note?: string;
  /** 链接/平台级补充字段，如控制台地址、厂商工单号、维护电话、附件说明等 */
  customFields?: CustomField[];
  accounts: Account[];
  updatedAt: number;
}

export interface Environment {
  id: string;
  name: string;
  kind: EnvKind;
  note?: string;
  /** 该环境关联的 Git 仓库（可一个或多个，含分支） */
  gitRepos?: GitRepo[];
  links: PlatformLink[];
  updatedAt: number;
}

/** 项目说明文档（Markdown 源文，支持代码 / mermaid 流程图渲染） */
export interface ProjectDoc {
  id: string;
  title: string;
  /** Markdown 源文 */
  content: string;
  updatedAt: number;
}

/** 备忘条目（项目内的待办 / 提醒） */
export interface MemoItem {
  id: string;
  text: string;
  done: boolean;
  /** 紧急：未完成时在浮动备忘里抖动标红提醒 */
  urgent?: boolean;
  /** 截止时间（epoch ms，可选）；逾期未完成会高亮提醒 */
  dueAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface Project {
  id: string;
  name: string;
  color?: string;
  favorite?: boolean;
  tags?: string[];
  note?: string;
  /** 项目说明（一个或多个 Markdown 文档） */
  docs?: ProjectDoc[];
  /** 项目备忘（聚合到浮动备忘录） */
  memos?: MemoItem[];
  environments: Environment[];
  createdAt: number;
  updatedAt: number;
}

/** 删除墓碑：用于多设备同步时防止「已删除项被旧副本复活」 */
export interface Tombstone {
  id: string;
  deletedAt: number;
}

/** 自托管同步配置（随保险箱一起加密存储，并在设备间同步） */
export interface SyncConfig {
  serverUrl: string;
  token: string;
  enabled: boolean;
}

/** 同步的设备本地状态（不加密、不同步：只是整数 revision 与时间戳） */
export interface SyncState {
  serverRevision: number;
  lastSyncAt?: number;
  lastError?: string;
}

// ---------------------------------------------------------------------------
// 多端同步：同一个保险箱可同时配置多个后端（自托管 / WebDAV / Git / 网盘），
// 每个目标各自独立推/拉。配置（含密钥）随保险箱一起加密存储并在设备间同步；
// 运行期的同步状态（tag/时间戳/错误）按目标 id 存在本地，不加密、不参与同步。
// ---------------------------------------------------------------------------

export type SyncTargetType =
  | 'self-hosted'
  | 'webdav'
  | 'github'
  | 'gitlab'
  | 'gitee'
  | 'google-drive'
  | 'onedrive'
  | 'dropbox'
  | 'synology';

interface SyncTargetCommon {
  /** 目标 id（创建时生成，作为本地同步状态 map 的键） */
  id: string;
  type: SyncTargetType;
  /** 用户自定义显示名 */
  label: string;
  /** 是否参与「同步全部」与修改后的自动同步 */
  enabled: boolean;
}

/** 自托管服务器：复用现有 /v1/vault 协议 */
export interface SelfHostedTarget extends SyncTargetCommon {
  type: 'self-hosted';
  serverUrl: string;
  token: string;
}

/** 通用 WebDAV（Nextcloud / 坚果云 / 群晖等） */
export interface WebDavTarget extends SyncTargetCommon {
  type: 'webdav';
  /** 目录或文件所在的基础 URL（不含文件名时与 filePath 拼接） */
  url: string;
  username: string;
  password: string;
  /** 保险箱密文文件名/相对路径，默认 vault.enc */
  filePath: string;
}

/** GitHub / GitLab 仓库（走各自的文件内容 API） */
export interface GitTarget extends SyncTargetCommon {
  type: 'github' | 'gitlab' | 'gitee';
  /** 自建实例的 API base，留空用官方默认 */
  apiBase?: string;
  /** GitHub: owner；GitLab: 命名空间（用于展示，实际用 projectId/owner+repo） */
  owner: string;
  repo: string;
  branch: string;
  /** 仓库内的密文文件路径，默认 vault.enc */
  filePath: string;
  /** Personal Access Token */
  token: string;
}

/** Google Drive / OneDrive / Dropbox：OAuth；Google 支持 Chrome 原生 getAuthToken（无 secret）或用户自填 */
export interface OAuthDriveTarget extends SyncTargetCommon {
  type: 'google-drive' | 'onedrive' | 'dropbox';
  /**
   * Google Drive 授权方式：
   *  - 'chrome'：Chrome 原生 identity.getAuthToken（manifest.oauth2，无 client_secret / refreshToken）
   *  - 'custom'（缺省兼容旧配置）：用户自带 OAuth 客户端（launchWebAuthFlow + PKCE）
   */
  authMode?: 'chrome' | 'custom';
  /** Chrome 原生授权模式是否已完成过授权 */
  chromeAuthorized?: boolean;
  clientId: string;
  /** Google 自定义模式必填（Web 应用客户端即便用 PKCE 也强制要 client_secret）；Chrome 模式与 OneDrive/Dropbox 留空 */
  clientSecret?: string;
  /** 自定义模式授权后获得，用于离线刷新 access token */
  refreshToken?: string;
  /** Google Drive 文件 id（首次创建后缓存） */
  fileId?: string;
  /** 密文文件名，默认 vault.enc */
  fileName: string;
}

/** 群晖 NAS：走 DSM FileStation Web API，登录支持两步验证(OTP)+受信设备令牌 */
export interface SynologyTarget extends SyncTargetCommon {
  type: 'synology';
  /** DSM 地址，含协议与端口，如 https://nas.example.com:5001 */
  baseUrl: string;
  account: string;
  password: string;
  /** 受信设备令牌(did)：首次用 OTP 登录后获得，之后免 OTP 静默登录 */
  did?: string;
  /** 共享文件夹内的完整路径，须以共享文件夹名开头，如 /home/vault.enc */
  filePath: string;
}

export type SyncTarget =
  | SelfHostedTarget
  | WebDavTarget
  | GitTarget
  | OAuthDriveTarget
  | SynologyTarget;

/** 单个同步目标的设备本地运行状态（不加密、不同步） */
export interface TargetSyncState {
  lastSyncAt?: number;
  lastError?: string;
  /** 远端版本标识（ETag / blob sha / drive etag / revision 串），用于乐观并发 */
  remoteTag?: string;
}

/** 按目标 id 索引的本地同步状态 */
export type SyncStateMap = Record<string, TargetSyncState>;

/** 脱敏后的目标视图（发给 UI）：完整配置但密钥字段被清空，可直接回填到编辑器。 */
export interface SyncTargetView {
  /** 密钥（token/password/refreshToken/clientSecret）已被清空的目标配置 */
  target: SyncTarget;
  /** 给 UI 展示的目标位置摘要，如 owner/repo、服务器域名 */
  summary: string;
  /** OAuth 目标是否已完成授权（有 refreshToken） */
  authorized?: boolean;
  state: TargetSyncState | null;
}

/** 首页仪表盘卡片类型 */
export type DashWidgetType =
  | 'stats'
  | 'todos'
  | 'calendar'
  | 'launcher'
  | 'weather'
  | 'image'
  // 第一批数据磁贴：全部读解锁态内存明文、纯本地、不联网
  | 'clock'
  | 'search'
  | 'totp'
  | 'health'
  | 'recent'
  | 'repos'
  | 'tags'
  | 'doc'
  | 'changed'
  | 'backup'
  // 联网磁贴：需用户显式开启联网 + 授权数据源后才请求
  | 'hotlist'
  | 'stocks'
  // CNB 代码仓库：需配置访问令牌 + 授权 api.cnb.cool 后才请求
  | 'cnb';

export interface DashWidget {
  id: string;
  type: DashWidgetType;
  /** 起始列 0-based（自由定位；缺省时按数组顺序迁移生成） */
  x?: number;
  /** 起始行 0-based */
  y?: number;
  /** 占列数（1..基准列数） */
  w?: number;
  /** 占行数（≥1） */
  h?: number;
  /** @deprecated 旧版列宽，迁移用 */
  span?: number;
  /** 各卡片自有配置 */
  config?: {
    /** 自定义标题（覆盖默认标题） */
    label?: string;
    /** weather */
    city?: string;
    lat?: number;
    lon?: number;
    /** 温度单位：摄氏(默认) / 华氏 */
    unit?: 'c' | 'f';
    /** hotlist / stocks：数据源（内置预设 key 或 'custom'）+ 自定义 URL + 展示条数 */
    source?: string;
    sourceUrl?: string;
    count?: number;
    /** stocks：股票代码，逗号分隔（如 AAPL,600519.SS,0700.HK） */
    symbols?: string;
    /** image */
    dataUrl?: string;
    caption?: string;
    /** 数据绑定：限定到某项目 / 文档 / 标签 */
    projectId?: string;
    docId?: string;
    tag?: string;
    /** launcher / repos / recent：仅展示收藏项目 */
    onlyFavorite?: boolean;
    /** totp / health：默认是否揭示敏感内容（缺省遮蔽） */
    reveal?: boolean;
    /** 磁贴隐私显示：soft 轻度隐蔽，strong 悬停/聚焦前强模糊 */
    privacyMode?: 'off' | 'soft' | 'strong';
  };
}

/** 仪表盘外观（玻璃拟态 + 背景），随看板一起加密存储。 */
export interface DashAppearance {
  /** 背景类型；缺省 'gradient' */
  bg?: 'none' | 'gradient' | 'image';
  /** 预设渐变的 key（见 lib/dashboard.ts 的 GRADIENTS） */
  gradient?: string;
  /** 自上传背景图（dataURL，≤1.5MB，存进加密 vault） */
  imageDataUrl?: string;
  /** 磁贴不透明度 0-100（玻璃拟态强度），缺省 75 */
  tileOpacity?: number;
  /** 磁贴背景模糊 px，缺省 8 */
  tileBlur?: number;
}

/** 一个仪表盘看板（一组磁贴 + 自己的外观）。 */
export interface DashBoard {
  id: string;
  name: string;
  widgets: DashWidget[];
  appearance?: DashAppearance;
}

export interface DashboardConfig {
  /** @deprecated 旧版单看板布局；加载时迁移进 boards，新代码勿直接读 */
  widgets?: DashWidget[];
  /** 多看板（页签切换）；为空时由 widgets 迁移而来 */
  boards?: DashBoard[];
  /** 当前激活看板 id */
  activeBoardId?: string;
}

/** 顶层工作区：个人 / 公司等大范围隔离；每个工作区有独立项目、首页看板与接口调试集合。 */
export interface Workspace {
  id: string;
  name: string;
  projects: Project[];
  dashboard?: DashboardConfig;
  /** 类 Postman 接口集合列表（随工作区加密与同步） */
  apiCollections?: ApiCollection[];
  /** 类 Postman 接口环境变量套（随工作区加密与同步） */
  apiEnvironments?: ApiEnvironment[];
  /** 当前工作区全局接口变量 */
  apiGlobalVariables?: ApiKeyValue[];
  createdAt: number;
  updatedAt: number;
}

/** CNB（cnb.cool）代码仓库集成配置（随保险箱一起加密存储并在设备间同步） */
export interface CnbConfig {
  /** 访问令牌（Bearer），加密存储 */
  token?: string;
  /** 要展示的顶层组织 slug（如 njly2013），可多个 */
  orgs?: string[];
  /** API base，留空用默认 https://api.cnb.cool（自建实例可改） */
  apiBase?: string;
}

export interface VaultSettings {
  /** 设置更新时间：用于多端同步时决定首页布局/主题/同步目标等设置的胜者 */
  updatedAt?: number;
  /** 空闲多少分钟后自动锁定；0 表示不自动锁定（不推荐） */
  autoLockMinutes: number;
  kdf: KdfConfig;
  /** @deprecated 旧版单一自托管同步配置；加载时迁移进 syncTargets，新代码勿用 */
  sync?: SyncConfig;
  /** 多端同步目标（自托管 / WebDAV / Git / 网盘），可并存 */
  syncTargets?: SyncTarget[];
  /** 内容修改后是否自动同步；undefined 视为开启 */
  syncAuto?: boolean;
  /** 填充后是否自动提交直接登录；只有 true 才开启 */
  autoSubmit?: boolean;
  /** 多步登录自动续填：点首步后自动填完后续步骤（密码 / TOTP）并前进；undefined 视为开启 */
  autoFlow?: boolean;
  /** 网页内助手：在已授权站点显示账号候选、保存/更新提示、TOTP 填充入口 */
  webAssist?: boolean;
  /** 全站登录捕获：需用户额外授予 http(s) 全站权限，用于新网站登录后提示保存 */
  webAssistAllSites?: boolean;
  /** 按站点静默名单（origin 列表）：这些网站不再自动弹出填充/保存提示，扩展弹窗仍可手动填充/捕获 */
  assistMutedOrigins?: string[];
  /** 网页 JSON 自动格式化：访问返回 JSON 的接口时把响应渲染成可折叠的树；需 http(s) 全站权限，默认关闭 */
  jsonViewerEnabled?: boolean;
  /** 保存/更新提示面板位置：右上角或居中 */
  capturePromptPlacement?: 'top-right' | 'center';
  /** 主题；undefined 视为跟随系统 */
  theme?: 'light' | 'dark' | 'system';
  /** 首页仪表盘布局 */
  dashboard?: DashboardConfig;
  /** 首页天气卡片是否允许联网获取；默认关闭，仅在用户显式开启后才请求第三方天气服务 */
  weatherEnabled?: boolean;
  /** 是否已展示过首次创建后的备份引导（一次性强提示）；undefined 视为未展示 */
  onboardedBackup?: boolean;
  /** 是否已展示过功能速启引导（网页提示 / 新网站捕获 / 联网磁贴） */
  onboardedFeatureSwitches?: boolean;
  /** 上次成功导出加密备份的时间（epoch ms）；用于提醒久未备份 */
  lastBackupAt?: number;
  /** 备份提醒「稍后再说」的静默截止时间（epoch ms）；在此之前不再提醒 */
  backupSnoozeUntil?: number;
  /** 是否彻底隐藏右下角的待办悬浮窗；undefined / false 视为显示 */
  floatingMemoHidden?: boolean;
  /** CNB 代码仓库集成（访问令牌 + 要展示的组织） */
  cnb?: CnbConfig;
  /** 沉浸式网页与输入框翻译配置（含各 AI / 翻译平台密钥，随金库端到端加密存储与同步） */
  translate?: TranslateSettings;
}

/** 解密后的保险箱明文数据（仅存在于内存中） */
export interface VaultData {
  version: number;
  /** @deprecated 旧版根项目树；新版读写当前工作区的 projects，并保持该字段镜像以兼容旧数据。 */
  projects: Project[];
  settings: VaultSettings;
  /** 工作区列表；旧数据加载时会自动迁移到“默认工作区”。 */
  workspaces?: Workspace[];
  /** 当前 UI / 捕获默认写入的工作区。 */
  activeWorkspaceId?: string;
  /** 当前激活工作区的接口集合镜像 */
  apiCollections?: ApiCollection[];
  /** 当前激活工作区的接口环境变量镜像 */
  apiEnvironments?: ApiEnvironment[];
  /** 当前激活工作区的全局接口变量镜像 */
  apiGlobalVariables?: ApiKeyValue[];
  /** 删除墓碑，用于同步合并 */
  tombstones: Tombstone[];
}

// ---------------------------------------------------------------------------
// 加密相关
// ---------------------------------------------------------------------------

export type KdfConfig =
  | { type: 'argon2id'; memKiB: number; iterations: number; parallelism: number }
  | { type: 'pbkdf2'; iterations: number; hash: 'SHA-256' };

/** AES-GCM 密文：iv 与密文(含 128bit tag)均为 base64 */
export interface CipherText {
  iv: string;
  ct: string;
}

/**
 * 落盘的加密保险箱（信封加密）。
 *  - 主密码 --KDF--> KEK
 *  - KEK 解开 wrappedKey 得到随机 DEK
 *  - DEK 解密 data 得到 VaultData
 * 服务器 / 磁盘 / 其它程序只能看到这个结构，没有主密码无法还原任何明文。
 */
export interface EncryptedVault {
  /** 结构 schema 版本，便于未来迁移 */
  version: number;
  /** 保险箱身份 id，创建时生成、永不改变；同步时用来判断是否同一个保险箱 */
  vaultId: string;
  kdf: KdfConfig;
  /** KEK 派生用的盐（非机密） */
  salt: string;
  /** 被主密码 KEK 包裹的 DEK */
  wrappedKey: CipherText;
  /** 生物识别注册：每个授权器一份用 PRF 派生 KEK 包裹的同一个 DEK 副本 */
  bioEnrollments?: BioEnrollment[];
  /** 被 DEK 加密的 VaultData JSON */
  data: CipherText;
  updatedAt: number;
  /** 本地保存计数（与服务器 revision 无关） */
  revision: number;
}

/** 生物识别注册项（含密文，存于 EncryptedVault） */
export interface BioEnrollment {
  id: string;
  /** 设备 / 授权器名称 */
  label: string;
  /** WebAuthn 凭据 id（base64url） */
  credentialId: string;
  /** PRF 盐（base64，非机密，固定不变） */
  prfSalt: string;
  /** PRF 派生 KEK 包裹的 DEK */
  wrappedKey: CipherText;
  createdAt: number;
}

/** 非机密的注册信息，解锁页用它发起 WebAuthn 断言 */
export interface BioEnrollmentPublic {
  id: string;
  label: string;
  credentialId: string;
  prfSalt: string;
}

// ---------------------------------------------------------------------------
// 消息 / 状态
// ---------------------------------------------------------------------------

/** 保险箱已锁定时后台抛出的错误文案；UI 据此把「保存失败」转为跳转锁屏。 */
export const VAULT_LOCKED_MSG = '保险箱已锁定';

export interface VaultStatus {
  /** 是否已创建过保险箱（设置过主密码） */
  initialized: boolean;
  /** 当前是否处于锁定状态 */
  locked: boolean;
  autoLockMinutes: number;
  /** 是否已注册过生物识别解锁 */
  hasBiometric: boolean;
  /** 同步是否已启用 */
  syncEnabled: boolean;
}

/** 登录捕获：检测到一次登录后等待用户确认保存/更新 */
export interface CaptureUpdateCandidate {
  accountId: string;
  accountLabel: string;
  username: string;
  /** 已保存租户；页面未能识别租户控件时供保存弹窗回填。 */
  tenant?: string;
  linkName: string;
}

export interface CaptureSaveTarget {
  projectId: string;
  projectName: string;
  envId: string;
  envName: string;
  linkId: string;
  linkName: string;
}

export interface CaptureProjectTarget {
  projectId: string;
  projectName: string;
  /** 该项目所属工作区（用于捕获浮层按工作区筛选项目） */
  workspaceId?: string;
  workspaceName?: string;
}

export interface CapturePending {
  id?: string;
  kind: 'new' | 'update';
  origin: string;
  url: string;
  /** 捕获时的网页标题，用于给新建链接命名 */
  pageTitle?: string;
  username: string;
  password: string;
  /** 登录页租户 / 企业 / 域字段的值（可选） */
  tenant?: string;
  /** 第三方登录来源，例如 Google / GitHub；这类登录可能没有本地密码。 */
  authProvider?: string;
  /** 注册或启用两步验证时捕获到的 TOTP 密钥 / otpauth:// URI */
  totp?: string;
  tabId?: number;
  createdAt?: number;
  /** 用户在页面浮层点了「关闭/稍后」：不再随同源后续页面重新展示，弹窗里仍可保存 */
  repromptMuted?: boolean;
  accountId?: string;
  /** 展示用：匹配到的链接名（update 时） */
  linkName?: string;
  /** 同一来源下可被本次捕获更新的已有账号（用户名变更/识别不准时供用户选择） */
  updateCandidates?: CaptureUpdateCandidate[];
  /** 可直接保存到的已有链接候选 */
  saveTargets?: CaptureSaveTarget[];
  /** 可选择保存并自动新建网站链接的项目候选（含所有工作区，按 workspaceId 区分） */
  projectTargets?: CaptureProjectTarget[];
  /** 供捕获浮层选择"保存到哪个工作区"；默认当前激活工作区 */
  workspaces?: { id: string; name: string }[];
  activeWorkspaceId?: string;
  /** UI 草稿：账号显示名 */
  accountLabel?: string;
  /** UI 草稿：保存到已有链接 */
  targetLinkId?: string;
}

/** 内容脚本观察到的登录后页面状态，用于降低错误密码时的保存误报。 */
export interface CaptureSuccessSignals {
  visiblePasswordFields: number;
  filledPasswordFields: number;
  visibleOtpFields: number;
  successHint: boolean;
  /** 页面上检测到明确的登录失败错误提示（密码错误/认证失败等），用于拦截假阳性成功判定 */
  hasLoginError?: boolean;
  /** 页面上展示的 TOTP 设置密钥 / otpauth:// URI（注册二次验证步骤） */
  totp?: string;
}

export interface AssistEntry {
  accountId: string;
  projectName: string;
  envName: string;
  envKind: EnvKind;
  linkName: string;
  accountLabel: string;
  username: string;
  /** 租户 / 企业 / 域：多租户系统登录页在用户名之外的第三个字段（可选） */
  tenant?: string;
  hasTotp: boolean;
}

export interface AssistSnapshot {
  locked: boolean;
  enabled: boolean;
  /** 锁定时用于判断当前网站是否已在保险箱收录，避免对陌生网站乱弹「已锁定」提示 */
  hasSavedSite?: boolean;
  /** 该站点在按站点静默名单里：页面浮层不再自动弹出任何提示 */
  muted?: boolean;
  origin: string;
  autoSubmit: boolean;
  /** 多步登录自动续填：点首步后自动把后续步骤（密码 / TOTP）填完并前进；undefined 视为开启 */
  autoFlow?: boolean;
  theme?: 'light' | 'dark' | 'system';
  capturePromptPlacement?: 'top-right' | 'center';
  matches: AssistEntry[];
}

export type ExportMode = 'encrypted' | 'json' | 'csv';
export type ImportMode = 'merge' | 'replace';
export type ImportFormat =
  | 'encrypted'
  | 'json'
  | 'csv'
  | 'chrome-csv'
  | 'bitwarden-csv'
  | '1password-csv'
  | 'google-authenticator';
