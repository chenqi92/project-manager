// 登录捕获后台链路的集成测试：用假 browser API 驱动真实的 background 消息路由，
// 覆盖「输错几次再输对」「纯密码表单」等真实登录时序。
import { beforeEach, describe, expect, it, vi } from 'vitest';

const localStore = new Map<string, unknown>();
const sessionStore = new Map<string, unknown>();

function storageArea(store: Map<string, unknown>) {
  return {
    async get(keys?: string | string[] | Record<string, unknown>) {
      const out: Record<string, unknown> = {};
      const list =
        keys == null
          ? [...store.keys()]
          : typeof keys === 'string'
            ? [keys]
            : Array.isArray(keys)
              ? keys
              : Object.keys(keys);
      for (const k of list) if (store.has(k)) out[k] = structuredClone(store.get(k));
      return out;
    },
    async set(items: Record<string, unknown>) {
      for (const [k, v] of Object.entries(items)) store.set(k, structuredClone(v));
    },
    async remove(keys: string | string[]) {
      for (const k of ([] as string[]).concat(keys)) store.delete(k);
    },
    async setAccessLevel() {},
  };
}

const noopEvent = { addListener: () => {}, removeListener: () => {}, hasListener: () => false };

let onMessageHandler:
  | ((msg: unknown, sender?: unknown) => Promise<{ ok: boolean; data?: unknown; error?: string }>)
  | null = null;

vi.mock('wxt/browser', () => ({
  browser: {
    storage: { local: storageArea(localStore), session: storageArea(sessionStore) },
    runtime: {
      onMessage: {
        addListener: (fn: typeof onMessageHandler) => {
          onMessageHandler = fn;
        },
      },
      onInstalled: noopEvent,
      setUninstallURL: async () => {},
      getURL: (p: string) => `chrome-extension://test${p}`,
      openOptionsPage: async () => {},
      sendMessage: async () => {},
    },
    idle: { onStateChanged: noopEvent, setDetectionInterval: () => {} },
    contextMenus: { create: () => {}, onClicked: noopEvent },
    permissions: {
      getAll: async () => ({ origins: ['<all_urls>'], permissions: [] }),
      onAdded: noopEvent,
      onRemoved: noopEvent,
    },
    omnibox: {
      setDefaultSuggestion: () => {},
      onInputChanged: noopEvent,
      onInputEntered: noopEvent,
    },
    commands: { onCommand: noopEvent },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      openPopup: async () => {},
    },
    scripting: {
      registerContentScripts: async () => {},
      unregisterContentScripts: async () => {},
      executeScript: async () => [],
    },
    tabs: {
      create: async () => ({}),
      get: async () => ({}),
      query: async () => [],
      remove: async () => {},
      sendMessage: async () => {},
      onUpdated: noopEvent,
    },
  },
}));

let now = 10_000_000;

const ORIGIN = 'https://app.example.com';
const LOGIN_URL = `${ORIGIN}/login`;
const HOME_URL = `${ORIGIN}/home`;
const TAB = { id: 5 };
const pageSender = (url: string) => ({ url, origin: ORIGIN, tab: TAB });
const senderFor = (url: string, tabId: number) => ({
  url,
  origin: new URL(url).origin,
  tab: { id: tabId },
});

async function sendMsg<T = unknown>(msg: Record<string, unknown>, sender?: unknown): Promise<T> {
  const res = await onMessageHandler!(msg, sender);
  if (!res.ok) throw new Error(res.error || '后台返回失败');
  return res.data as T;
}

const cleanSignals: {
  visiblePasswordFields: number;
  filledPasswordFields: number;
  visibleOtpFields: number;
  successHint: boolean;
  hasLoginError?: boolean;
  totp: string;
} = {
  visiblePasswordFields: 0,
  filledPasswordFields: 0,
  visibleOtpFields: 0,
  successHint: false,
  totp: '',
};
const loginPageSignals = { ...cleanSignals, visiblePasswordFields: 1 };

async function candidate(password: string, username = '', tenant?: string) {
  await sendMsg(
    {
      type: 'capture:candidate',
      origin: ORIGIN,
      url: LOGIN_URL,
      title: '登录',
      username,
      password,
      tenant,
    },
    pageSender(LOGIN_URL),
  );
}

async function federatedCandidate(provider = 'Google', tabId = TAB.id) {
  await sendMsg(
    {
      type: 'capture:candidate',
      origin: ORIGIN,
      url: LOGIN_URL,
      title: '登录',
      username: `${provider} 登录`,
      password: '',
      authProvider: provider,
    },
    senderFor(LOGIN_URL, tabId),
  );
}

async function successCheckInTab(url: string, tabId: number, signals = cleanSignals) {
  return sendMsg<{
    pending?: boolean;
    id?: string;
    kind?: string;
    username?: string;
    accountId?: string;
    authProvider?: string;
  } | null>(
    { type: 'capture:successCheck', origin: new URL(url).origin, url, title: '首页', signals },
    senderFor(url, tabId),
  );
}

async function successCheck(url: string, signals = cleanSignals) {
  return successCheckInTab(url, TAB.id, signals);
}

async function setupVault(withAccount?: { username: string; password: string; tenant?: string }) {
  const { emptyVaultData } = await import('@/lib/vault-core');
  const { newAccount, newEnvironment, newLink, newProject } = await import('@/lib/vault-ops');
  await sendMsg({
    type: 'vault:create',
    password: 'master-pass-1',
    kdf: { type: 'pbkdf2', iterations: 1000, hash: 'SHA-256' },
  });
  const data = emptyVaultData();
  const link = newLink({ name: '控制台', url: `${ORIGIN}/` });
  if (withAccount) link.accounts.push(newAccount(withAccount));
  const env = newEnvironment({ name: '生产', kind: 'prod', links: [link] });
  data.projects.push(newProject({ name: '示例项目', environments: [env] }));
  await sendMsg({ type: 'vault:save', data });
  return link.id;
}

async function vaultAccounts() {
  const data = await sendMsg<{
    projects: { environments: { links: { accounts: { username: string; password: string; tenant?: string }[] }[] }[] }[];
  }>({ type: 'vault:get' });
  return data.projects.flatMap((p) =>
    p.environments.flatMap((e) => e.links.flatMap((l) => l.accounts)),
  );
}

beforeEach(async () => {
  vi.resetModules();
  localStore.clear();
  sessionStore.clear();
  onMessageHandler = null;
  now = 10_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  (globalThis as { defineBackground?: unknown }).defineBackground = (fn: () => void) => {
    fn();
  };
  await import('@/entrypoints/background');
  expect(onMessageHandler).toBeTruthy();
});

describe('登录捕获：输错密码后重试', () => {
  it('几次失败提交后输入正确密码，仍会弹出保存提示且密码是最后一次的', async () => {
    await setupVault();

    // 第一次输错：提交 → 回到登录页（密码框可见），不判定成功
    await candidate('wrong-1');
    now += 2_000;
    expect(await successCheck(LOGIN_URL, loginPageSignals)).toBeNull();

    // 第二次输错
    now += 40_000;
    await candidate('wrong-2');
    now += 2_000;
    expect(await successCheck(LOGIN_URL, loginPageSignals)).toBeNull();

    // 最后输对：跳转到无密码框的页面
    now += 40_000;
    await candidate('correct-pw', 'admin');
    now += 2_000;
    const res = await successCheck(HOME_URL);
    expect(res?.pending).toBe(true);
    expect(res?.kind).toBe('new');
    expect(res?.username).toBe('admin');

    await sendMsg(
      { type: 'capture:save', id: res!.id },
      pageSender(HOME_URL),
    );
    const accounts = await vaultAccounts();
    expect(accounts).toHaveLength(1);
    expect(accounts[0]!.password).toBe('correct-pw');
  });
});

describe('登录捕获：提示的重新展示与关闭', () => {
  it('未处理的提示会随同源页面切换重新展示；浮层关闭后不再弹，但弹窗兜底仍可取到', async () => {
    await setupVault();

    await candidate('pw-1', 'admin');
    now += 2_000;
    const res = await successCheck(HOME_URL);
    expect(res?.pending).toBe(true);

    // 用户没处理就切到站内其它页面：按设计重新展示同一条提示
    now += 5_000;
    const again = await successCheck(`${ORIGIN}/settings`);
    expect(again?.pending).toBe(true);
    expect(again?.id).toBe(res!.id);

    // 用户点了浮层的「关闭」：后台标记后，后续页面不再重新展示
    await sendMsg(
      { type: 'capture:muteReprompt', id: res!.id },
      pageSender(`${ORIGIN}/settings`),
    );
    now += 5_000;
    expect(await successCheck(`${ORIGIN}/profile`)).toBeNull();
    now += 60_000;
    expect(await successCheck(`${ORIGIN}/orders`)).toBeNull();

    // 扩展弹窗兜底仍能取到这条待保存捕获
    const pending = await sendMsg<{ id?: string } | null>({ type: 'capture:pending' });
    expect(pending?.id).toBe(res!.id);

    // 之后一次新的真实登录（新候选）仍会正常提示
    now += 30_000;
    await candidate('pw-1', 'admin');
    now += 2_000;
    expect((await successCheck(HOME_URL))?.pending).toBe(true);
  });
});

describe('按站点静默（assist:muteSite）', () => {
  it('静默后清掉候选与待处理捕获，新登录不再提示，快照带 muted 且镜像写入 storage.local', async () => {
    await setupVault();

    // 先制造一条待处理捕获
    await candidate('pw-1', 'admin');
    now += 2_000;
    const res = await successCheck(HOME_URL);
    expect(res?.pending).toBe(true);

    // 页面浮层点「此网站不再提示」
    await sendMsg({ type: 'assist:muteSite' }, pageSender(HOME_URL));

    // 已有的待处理捕获被清掉，弹窗兜底也取不到
    expect(await sendMsg({ type: 'capture:pending' })).toBeNull();
    expect(await successCheck(`${ORIGIN}/settings`)).toBeNull();

    // 之后的登录提交被直接忽略
    now += 30_000;
    await candidate('pw-2', 'admin');
    now += 2_000;
    expect(await successCheck(HOME_URL)).toBeNull();

    // 快照带 muted 且不返回匹配（浮层据此不再弹任何提示）
    const snap = await sendMsg<{ muted?: boolean; matches: unknown[] }>(
      { type: 'assist:matches', url: HOME_URL },
      pageSender(HOME_URL),
    );
    expect(snap.muted).toBe(true);
    expect(snap.matches).toHaveLength(0);

    // 新模型：命中链接 → 关该链接的 autoAssist（随同步走），不再往 assistMutedOrigins 塞 origin；
    // storage.local 按 host 留镜像（锁定时判断用）。
    const data = await sendMsg<{
      settings: { assistMutedOrigins?: string[] };
      projects: { environments: { links: { autoAssist?: boolean }[] }[] }[];
    }>({ type: 'vault:get' });
    expect(data.projects[0]!.environments[0]!.links[0]!.autoAssist).toBe(false);
    expect(data.settings.assistMutedOrigins ?? []).not.toContain(ORIGIN);
    expect(localStore.get('assistMutedOrigins')).toEqual(['app.example.com']);
  });

  it('锁定后静默站点的快照仍返回 muted（读 storage.local 镜像）', async () => {
    await setupVault();
    await sendMsg({ type: 'assist:muteSite' }, pageSender(HOME_URL));
    await sendMsg({ type: 'vault:lock' });

    const snap = await sendMsg<{ locked: boolean; muted?: boolean }>(
      { type: 'assist:matches', url: HOME_URL },
      pageSender(HOME_URL),
    );
    expect(snap.locked).toBe(true);
    expect(snap.muted).toBe(true);
  });

  it('popup 手动捕获是用户主动发起，不受静默限制', async () => {
    await setupVault();
    await sendMsg({ type: 'assist:muteSite' }, pageSender(HOME_URL));

    const res = await sendMsg<{ pending?: boolean } | null>({
      type: 'capture:manual',
      url: LOGIN_URL,
      title: '登录',
      username: 'admin',
      password: 'pw-1',
    });
    expect(res?.pending).toBe(true);
  });
});

describe('登录捕获：只有密码框的表单', () => {
  it('首次登录能以空用户名保存', async () => {
    await setupVault();

    await candidate('only-pw-1');
    now += 2_000;
    const res = await successCheck(HOME_URL);
    expect(res?.pending).toBe(true);
    expect(res?.kind).toBe('new');
    expect(res?.username).toBe('');

    await sendMsg({ type: 'capture:save', id: res!.id }, pageSender(HOME_URL));
    const accounts = await vaultAccounts();
    expect(accounts).toHaveLength(1);
    expect(accounts[0]!.username).toBe('');
    expect(accounts[0]!.password).toBe('only-pw-1');
  });

  it('已保存过且密码未变时不再重复提示', async () => {
    await setupVault({ username: '', password: 'only-pw-1' });

    await candidate('only-pw-1');
    now += 2_000;
    expect(await successCheck(HOME_URL)).toBeNull();
  });

  it('密码变化时提示更新已有的无用户名账号，而不是提示新建', async () => {
    await setupVault({ username: '', password: 'only-pw-1' });

    await candidate('only-pw-2');
    now += 2_000;
    const res = await successCheck(HOME_URL);
    expect(res?.pending).toBe(true);
    expect(res?.kind).toBe('update');
    expect(res?.accountId).toBeTruthy();

    await sendMsg({ type: 'capture:save', id: res!.id }, pageSender(HOME_URL));
    const accounts = await vaultAccounts();
    expect(accounts).toHaveLength(1);
    expect(accounts[0]!.password).toBe('only-pw-2');
  });
});

describe('登录捕获：租户保存与更新回填', () => {
  it('把页面捕获到的 tenantName 值持久化到账号', async () => {
    await setupVault();

    await candidate('pw-1', 'admin', '飞睿得研发部');
    now += 2_000;
    const res = await successCheck(HOME_URL);
    expect(res?.pending).toBe(true);

    await sendMsg({ type: 'capture:save', id: res!.id }, pageSender(HOME_URL));

    expect((await vaultAccounts())[0]?.tenant).toBe('飞睿得研发部');
  });

  it('更新候选包含已保存租户，供页面采集为空时回填', async () => {
    await setupVault({ username: 'admin', password: 'old-pw', tenant: '飞睿得研发部' });

    await candidate('new-pw', 'admin');
    now += 2_000;
    const res = await sendMsg<{
      pending?: boolean;
      id?: string;
      updateCandidates?: { username: string; tenant?: string }[];
    }>(
      { type: 'capture:successCheck', origin: ORIGIN, url: HOME_URL, title: '首页', signals: cleanSignals },
      pageSender(HOME_URL),
    );

    expect(res?.pending).toBe(true);
    expect(res?.updateCandidates?.[0]).toMatchObject({
      username: 'admin',
      tenant: '飞睿得研发部',
    });
  });
});

describe('登录捕获：第三方授权完成时机', () => {
  it('授权回调前不弹保存，回到站点后才创建并持续重现提示', async () => {
    await setupVault();

    await federatedCandidate('Google');
    now += 3_000;

    // 仍停在发起登录的页面：即使已经没有密码框，也不能把等待时间当成授权成功。
    expect(await successCheck(LOGIN_URL)).toBeNull();

    const callbackUrl = `${ORIGIN}/auth/callback?code=ok`;
    const completed = await successCheck(callbackUrl);
    expect(completed).toMatchObject({ pending: true, authProvider: 'Google' });

    // 回调后站内继续跳转时，同一条提示仍会恢复，不随导航消失。
    now += 1_000;
    const restored = await successCheck(HOME_URL);
    expect(restored?.id).toBe(completed?.id);
  });

  it('观察到同标签页 IdP 导航后，即使最终回到原登录地址也只在回调后提示', async () => {
    await setupVault();
    await federatedCandidate('Google');

    now += 2_000;
    expect(await successCheck(LOGIN_URL)).toBeNull();

    const authorizeUrl =
      `https://accounts.google.com/o/oauth2/v2/auth?client_id=abc` +
      `&redirect_uri=${encodeURIComponent(LOGIN_URL)}&response_type=code`;
    await sendMsg({ type: 'capture:oauthNav', url: authorizeUrl }, senderFor(authorizeUrl, TAB.id));

    now += 650;
    const completed = await successCheck(LOGIN_URL);
    expect(completed).toMatchObject({ pending: true, authProvider: 'Google' });
  });

  it('弹窗式 OAuth 候选按标签页隔离，回调完成后由发起页接管提示', async () => {
    await setupVault();
    await federatedCandidate('Google', 5);

    const popupTabId = 9;
    const callbackUrl = `${ORIGIN}/auth/callback`;
    const authorizeUrl =
      `https://accounts.google.com/o/oauth2/v2/auth?client_id=abc` +
      `&redirect_uri=${encodeURIComponent(callbackUrl)}&response_type=code`;
    now += 1_000;
    await sendMsg({ type: 'capture:oauthNav', url: authorizeUrl }, senderFor(authorizeUrl, popupTabId));

    // 授权弹窗尚未回调时，发起页不能跨 tab 消费弹窗候选，也不能按超时误判成功。
    now += 2_000;
    expect(await successCheckInTab(LOGIN_URL, 5)).toBeNull();

    const popupCompleted = await successCheckInTab(callbackUrl, popupTabId);
    expect(popupCompleted).toMatchObject({ pending: true, authProvider: 'Google' });

    // 弹窗回调建立 pending 后，仍停在原地址的发起页可以接管同一条提示。
    const openerRestored = await successCheckInTab(LOGIN_URL, 5);
    expect(openerRestored?.id).toBe(popupCompleted?.id);
  });
});

describe('按站点静默：陌生站、锁定态与 www. 互认', () => {
  it('未收纳的陌生站点点「此网站不再提示」后持久静默，不再重复弹保存或锁定提示', async () => {
    await setupVault();
    // 开启全站捕获，模拟陌生网站
    const data = await sendMsg<Record<string, any>>({ type: 'vault:get' });
    data.settings.webAssistAllSites = true;
    await sendMsg({ type: 'vault:save', data });

    const strangerOrigin = 'https://stranger.example.org';
    const strangerLogin = `${strangerOrigin}/login`;
    const strangerHome = `${strangerOrigin}/home`;

    await sendMsg(
      {
        type: 'capture:candidate',
        origin: strangerOrigin,
        url: strangerLogin,
        title: '陌生站登录',
        username: 'bob',
        password: 'pw-stranger',
      },
      senderFor(strangerLogin, 11),
    );
    now += 2_000;
    const prompt = await successCheckInTab(strangerHome, 11);
    expect(prompt?.pending).toBe(true);

    // 点「此网站不再提示」
    await sendMsg({ type: 'assist:muteSite' }, senderFor(strangerHome, 11));

    // 已持久化到 assistMutedOrigins 与 storage.local 镜像
    const after = await sendMsg<{ settings: { assistMutedOrigins?: string[] } }>({ type: 'vault:get' });
    expect(after.settings.assistMutedOrigins).toContain(strangerOrigin);
    expect(localStore.get('assistMutedOrigins')).toContain('stranger.example.org');

    // 即使清空 sessionStorage（模拟重启浏览器），再次在同站或 www. 变体登录也绝不再提示
    sessionStore.delete('assistSnoozedOrigins');
    now += 30_000;
    const wwwLogin = 'https://www.stranger.example.org/login';
    const wwwHome = 'https://www.stranger.example.org/home';
    await sendMsg(
      {
        type: 'capture:candidate',
        origin: 'https://www.stranger.example.org',
        url: wwwLogin,
        title: '陌生站登录',
        username: 'bob',
        password: 'pw-stranger-2',
      },
      senderFor(wwwLogin, 12),
    );
    now += 2_000;
    expect(await successCheckInTab(wwwHome, 12)).toBeNull();

    // 锁定时同样返回 muted: true
    await sendMsg({ type: 'vault:lock' });
    const lockedSnap = await sendMsg<{ locked: boolean; muted?: boolean }>(
      { type: 'assist:matches', url: wwwHome },
      senderFor(wwwHome, 12),
    );
    expect(lockedSnap.locked).toBe(true);
    expect(lockedSnap.muted).toBe(true);
  });

  it('锁定状态下点「此网站不再提示」立即生效，解锁后自动合并进保险箱', async () => {
    await setupVault();
    await sendMsg({ type: 'vault:lock' });

    const site = 'https://locked-mute.example.net';
    await sendMsg({ type: 'assist:muteSite' }, senderFor(`${site}/login`, 13));

    const snapLocked = await sendMsg<{ locked: boolean; muted?: boolean }>(
      { type: 'assist:matches', url: `${site}/login` },
      senderFor(`${site}/login`, 13),
    );
    expect(snapLocked.muted).toBe(true);

    await sendMsg({ type: 'vault:unlock', password: 'master-pass-1' });
    const data = await sendMsg<{ settings: { assistMutedOrigins?: string[] } }>({ type: 'vault:get' });
    expect(data.settings.assistMutedOrigins).toContain(site);
  });
});

describe('登录捕获：已存网站识别与防重复保存', () => {
  it('www. 与裸域等价识别：同密码静默跳过，改密提示更新而不重复新建', async () => {
    await setupVault({ username: 'admin', password: 'pw-same' });
    // 把链接改为裸域 https://example.com/
    const data = await sendMsg<Record<string, any>>({ type: 'vault:get' });
    data.settings.webAssistAllSites = true;
    data.projects[0].environments[0].links[0].url = 'https://example.com/';
    await sendMsg({ type: 'vault:save', data });

    // 在 www.example.com 用同账号密码登录 -> 静默跳过
    const wwwLogin = 'https://www.example.com/login';
    const wwwHome = 'https://www.example.com/dashboard';
    await sendMsg(
      {
        type: 'capture:candidate',
        origin: 'https://www.example.com',
        url: wwwLogin,
        title: '登录',
        username: 'admin',
        password: 'pw-same',
      },
      senderFor(wwwLogin, 21),
    );
    now += 2_000;
    expect(await successCheckInTab(wwwHome, 21)).toBeNull();

    // 在 www.example.com 改密码 -> 提示 update 而非 new
    now += 30_000;
    await sendMsg(
      {
        type: 'capture:candidate',
        origin: 'https://www.example.com',
        url: wwwLogin,
        title: '登录',
        username: 'admin',
        password: 'pw-updated',
      },
      senderFor(wwwLogin, 21),
    );
    now += 2_000;
    const upd = await successCheckInTab(wwwHome, 21);
    expect(upd?.pending).toBe(true);
    expect(upd?.kind).toBe('update');
    expect(upd?.accountId).toBeTruthy();
  });

  it('path-prefix 链接在独立 /login 路径登录仍能识别已有账号，不重复新建', async () => {
    await setupVault({ username: 'alice', password: 'pw-path' });
    const data = await sendMsg<Record<string, any>>({ type: 'vault:get' });
    data.projects[0].environments[0].links[0].url = `${ORIGIN}/admin`;
    data.projects[0].environments[0].links[0].matchMode = 'path-prefix';
    await sendMsg({ type: 'vault:save', data });

    await candidate('pw-path', 'alice');
    now += 2_000;
    expect(await successCheck(HOME_URL)).toBeNull();
  });

  it('两步登录抓不到用户名或抓到掩码手机号，但密码与已存一致时静默跳过', async () => {
    await setupVault({ username: '13800138000', password: 'pw-secret' });

    // 抓到空用户名
    await candidate('pw-secret', '');
    now += 2_000;
    expect(await successCheck(HOME_URL)).toBeNull();

    // 抓到掩码手机号
    now += 30_000;
    await candidate('pw-secret', '138****8000');
    now += 2_000;
    expect(await successCheck(HOME_URL)).toBeNull();

    // 单账号站点改密且抓不到用户名 -> 提示更新而非新建重复项
    now += 30_000;
    await candidate('pw-secret-new', '');
    now += 2_000;
    const upd = await successCheck(HOME_URL);
    expect(upd?.pending).toBe(true);
    expect(upd?.kind).toBe('update');
  });

  it('capture:save 遇到同用户名重复提交时原地更新而不创建重复账号', async () => {
    await setupVault({ username: 'admin', password: 'pw-old' });

    await candidate('pw-new', 'temp-user');
    now += 2_000;
    const res = await successCheck(HOME_URL);
    expect(res?.pending).toBe(true);
    expect(res?.kind).toBe('new');

    // 用户在浮层里把用户名改成了已有的 admin 再点保存 -> 原地更新，不新增第二条 admin
    await sendMsg(
      { type: 'capture:save', id: res!.id, username: 'ADMIN' },
      pageSender(HOME_URL),
    );
    const accounts = await vaultAccounts();
    expect(accounts).toHaveLength(1);
    expect(accounts[0]!.password).toBe('pw-new');
  });

  it('锁定时清除 session 中的 recentAutoFills 明文缓存', async () => {
    await setupVault({ username: 'admin', password: 'pw-autofill' });
    sessionStore.set('recentAutoFills', {
      'tab:5:https://app.example.com': {
        origin: ORIGIN,
        username: 'admin',
        password: 'pw-autofill',
        at: now,
      },
    });
    await sendMsg({ type: 'vault:lock' });
    expect(sessionStore.has('recentAutoFills')).toBe(false);
  });
});

describe('防误报与锁定态站点识别', () => {
  it('锁定状态下仅已保存账号的站点返回 hasSavedSite=true，陌生站点返回 false', async () => {
    await setupVault({ username: 'admin', password: 'pw' });
    await sendMsg({ type: 'vault:lock' });

    const knownSnap = await sendMsg<{ locked: boolean; hasSavedSite?: boolean }>(
      { type: 'assist:matches', url: LOGIN_URL },
      pageSender(LOGIN_URL),
    );
    expect(knownSnap.locked).toBe(true);
    expect(knownSnap.hasSavedSite).toBe(true);

    const unknownUrl = 'https://stranger.example.org/login';
    const unknownSnap = await sendMsg<{ locked: boolean; hasSavedSite?: boolean }>(
      { type: 'assist:matches', url: unknownUrl },
      senderFor(unknownUrl, 12),
    );
    expect(unknownSnap.locked).toBe(true);
    expect(unknownSnap.hasSavedSite).toBe(false);
  });

  it('页面检测到明确登录错误提示时不误弹保存框，关闭弹窗取消候选后不误弹保存框', async () => {
    await setupVault();

    await candidate('wrong-pw', 'admin');
    now += 3_000;
    expect(
      await successCheck(`${ORIGIN}/login-error`, {
        ...cleanSignals,
        hasLoginError: true,
      }),
    ).toBeNull();

    // 用户重新输入一半点关闭弹窗 -> 取消候选
    await candidate('half-pw', 'admin');
    await sendMsg({ type: 'capture:cancelCandidate' }, pageSender(LOGIN_URL));
    now += 3_000;
    expect(await successCheck(HOME_URL)).toBeNull();
  });
});
