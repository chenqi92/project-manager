// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

const mockGetManifest = vi.fn();

vi.mock('wxt/browser', () => ({
  browser: {
    runtime: {
      getManifest: () => mockGetManifest(),
    },
    identity: {
      getRedirectURL: () => 'https://oiijkibofmpjgiojfidjagnndojplkdm.chromiumapp.org/',
      launchWebAuthFlow: vi.fn(),
    },
  },
}));

import {
  BUILTIN_OAUTH_CLIENT_ID,
  authorizeGoogleChrome,
  getChromeGoogleToken,
  hasChromeGoogleOAuth,
  prefersChromeGoogleOAuth,
  refreshAccessToken,
} from '../lib/oauth';
import { originsFor, toTargetView } from '../lib/sync-providers';
import { clearDriveTokenCache, createOAuthDriveProvider } from '../lib/sync-providers/oauth-drive';
import type { EncryptedVault, OAuthDriveTarget } from '../lib/types';

const vault = {
  version: 1,
  vaultId: 'vid-gdrive',
  data: { iv: 'aa', ct: '密文' },
} as unknown as EncryptedVault;

const chromeTarget: OAuthDriveTarget = {
  id: 'gd-chrome',
  type: 'google-drive',
  authMode: 'chrome',
  chromeAuthorized: true,
  label: 'Google Drive',
  enabled: true,
  clientId: '',
  fileName: 'vault.enc',
};

const customTarget: OAuthDriveTarget = {
  id: 'gd-custom',
  type: 'google-drive',
  authMode: 'custom',
  label: 'Google Drive 自定义',
  enabled: true,
  clientId: 'custom-id.apps.googleusercontent.com',
  clientSecret: 'custom-sec',
  refreshToken: 'ref-tok',
  fileName: 'vault.enc',
};

function json(obj: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

afterEach(() => {
  clearDriveTokenCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  mockGetManifest.mockReset();
});

describe('Chrome 原生 Google OAuth 能力检测与授权', () => {
  it('不内置 google-drive client_id 或任何 client_secret', () => {
    expect(BUILTIN_OAUTH_CLIENT_ID['google-drive']).toBeUndefined();
    expect(BUILTIN_OAUTH_CLIENT_ID.dropbox).toBeTruthy();
    expect(BUILTIN_OAUTH_CLIENT_ID.onedrive).toBeTruthy();
  });

  it('manifest.oauth2 与 chrome.identity.getAuthToken 同时存在时才启用 Chrome 原生模式', () => {
    mockGetManifest.mockReturnValue({ oauth2: { client_id: '138530884390-chrome.apps.googleusercontent.com' } });
    vi.stubGlobal('chrome', { identity: { getAuthToken: vi.fn() } });
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36' });

    expect(hasChromeGoogleOAuth()).toBe(true);
    expect(prefersChromeGoogleOAuth()).toBe(true);

    // Edge 不默认走 Chrome 原生授权
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0' });
    expect(hasChromeGoogleOAuth()).toBe(true);
    expect(prefersChromeGoogleOAuth()).toBe(false);

    // Brave 不默认走 Chrome 原生授权
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 Chrome/130.0.0.0', brave: {} });
    expect(prefersChromeGoogleOAuth()).toBe(false);

    // manifest 未配置 oauth2 时不可用
    mockGetManifest.mockReturnValue({});
    expect(hasChromeGoogleOAuth()).toBe(false);
    expect(prefersChromeGoogleOAuth()).toBe(false);
  });

  it('getChromeGoogleToken 兼容对象返回值与纯字符串返回值', async () => {
    const getAuthToken = vi
      .fn()
      .mockResolvedValueOnce({ token: 'tok-obj' })
      .mockResolvedValueOnce('tok-str');
    vi.stubGlobal('chrome', { identity: { getAuthToken } });

    expect(await getChromeGoogleToken(false)).toBe('tok-obj');
    expect(await getChromeGoogleToken(true)).toBe('tok-str');
  });

  it('authorizeGoogleChrome 在 forceRefresh 时先清旧缓存再交互式获取', async () => {
    mockGetManifest.mockReturnValue({ oauth2: { client_id: 'cid' } });
    const getAuthToken = vi
      .fn()
      .mockResolvedValueOnce({ token: 'old-tok' })
      .mockResolvedValueOnce({ token: 'new-tok' });
    const removeCachedAuthToken = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('chrome', { identity: { getAuthToken, removeCachedAuthToken } });

    await authorizeGoogleChrome({ forceRefresh: true });

    expect(getAuthToken).toHaveBeenNthCalledWith(1, { interactive: false });
    expect(removeCachedAuthToken).toHaveBeenCalledWith({ token: 'old-tok' });
    expect(getAuthToken).toHaveBeenNthCalledWith(2, { interactive: true });
  });
});

describe('GoogleDriveProvider（Chrome 原生模式 + 自定义回退）', () => {
  it('Chrome 模式 pull 直接用 getAuthToken 读取 appDataFolder，遇到 401 自动清缓存并重试一次', async () => {
    const getAuthToken = vi
      .fn()
      .mockResolvedValueOnce({ token: 'stale-tok' })
      .mockResolvedValueOnce({ token: 'fresh-tok' })
      .mockResolvedValueOnce({ token: 'fresh-tok' });
    const removeCachedAuthToken = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('chrome', { identity: { getAuthToken, removeCachedAuthToken } });

    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls++;
        const auth = (init?.headers as Record<string, string>)?.Authorization;
        if (calls === 1) {
          expect(auth).toBe('Bearer stale-tok');
          return new Response('unauthorized', { status: 401 });
        }
        if (calls === 2) {
          expect(auth).toBe('Bearer fresh-tok');
          expect(url).toContain('spaces=appDataFolder');
          return json({ files: [{ id: 'file-1' }] });
        }
        expect(url).toContain('/files/file-1?alt=media');
        return json(vault, 200, { ETag: '"etag-1"' });
      }),
    );

    const snap = await createOAuthDriveProvider(chromeTarget).pull();
    expect(removeCachedAuthToken).toHaveBeenCalledWith({ token: 'stale-tok' });
    expect(snap?.tag).toBe('etag-1');
    expect(snap?.vault.vaultId).toBe('vid-gdrive');
  });

  it('Chrome 模式未授权时抛出 auth 错误', async () => {
    const getAuthToken = vi.fn().mockRejectedValue(new Error('OAuth2 not granted'));
    vi.stubGlobal('chrome', { identity: { getAuthToken } });

    await expect(createOAuthDriveProvider(chromeTarget).preflight()).rejects.toThrow(/尚未在本浏览器授权/);
  });

  it('自定义模式遇到 Google invalid_client 时返回明确重授权提示', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ error: 'invalid_client', error_description: 'Unauthorized' }, 401)),
    );

    await expect(
      refreshAccessToken('google-drive', customTarget.clientId, 'ref', 'revoked-secret'),
    ).rejects.toThrow(/凭据或授权已失效/);
  });

  it('originsFor 与 toTargetView 正确区分 Chrome 模式与自定义模式', () => {
    expect(originsFor(chromeTarget)).toEqual(['https://www.googleapis.com/*']);
    expect(originsFor(customTarget)).toEqual([
      'https://www.googleapis.com/*',
      'https://oauth2.googleapis.com/*',
      'https://accounts.google.com/*',
    ]);

    const chromeView = toTargetView(chromeTarget, {});
    expect(chromeView.authorized).toBe(true);
    expect(chromeView.summary).toContain('Chrome 账号');

    const unauthChromeView = toTargetView({ ...chromeTarget, chromeAuthorized: false }, {});
    expect(unauthChromeView.authorized).toBe(false);

    const customView = toTargetView(customTarget, {});
    expect(customView.authorized).toBe(true);
    expect((customView.target as OAuthDriveTarget).clientSecret).toBe('');
    expect((customView.target as OAuthDriveTarget).refreshToken).toBe('');
  });
});
