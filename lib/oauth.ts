// ---------------------------------------------------------------------------
// 网盘 OAuth：
//  - Google Drive（Chrome 默认）：走 chrome.identity.getAuthToken + manifest.oauth2
//    （Google「Chrome 扩展」客户端无 client_secret，令牌刷新由 Chrome 托管）。
//  - Google Drive（自定义模式 / 非 Chrome 浏览器）：用户自带「Web 应用」凭据走 launchWebAuthFlow + PKCE。
//  - OneDrive / Dropbox：公共客户端（PKCE，无需 client_secret），走 browser.identity.launchWebAuthFlow。
// ---------------------------------------------------------------------------
import { browser } from 'wxt/browser';
import { encodeUtf8, randomBytes, toB64 } from './crypto';

export type DriveKind = 'google-drive' | 'onedrive' | 'dropbox';

export const GOOGLE_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';

interface Endpoint {
  auth: string;
  token: string;
  scope: string;
  extraAuth: Record<string, string>;
}

const ENDPOINTS: Record<DriveKind, Endpoint> = {
  'google-drive': {
    auth: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    scope: GOOGLE_DRIVE_SCOPE,
    extraAuth: { access_type: 'offline', prompt: 'consent' },
  },
  onedrive: {
    auth: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    token: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    scope: 'Files.ReadWrite.AppFolder offline_access',
    extraAuth: { prompt: 'select_account' },
  },
  // Dropbox：注册为「App folder」访问类型的 scoped app，PKCE 公共客户端、无需 secret。
  // token_access_type=offline 才会返回 refresh_token。
  dropbox: {
    auth: 'https://www.dropbox.com/oauth2/authorize',
    token: 'https://api.dropboxapi.com/oauth2/token',
    scope: 'files.content.write files.content.read',
    extraAuth: { token_access_type: 'offline' },
  },
};

/**
 * 内置默认 client_id（仅限无 client_secret 的 PKCE 公共客户端）。
 *  - dropbox / onedrive：公共客户端，client_id 非机密，可直接内置。
 *  - google-drive：Chrome 走 manifest.oauth2（无 secret），绝不在前端打包任何 client_secret。
 */
export const BUILTIN_OAUTH_CLIENT_ID: Partial<Record<DriveKind, string>> = {
  dropbox: 'z3ju32x275qszk8',
  onedrive: '2bec0c65-e8d2-4ff0-8ea5-1c5a7c0aa620',
};

type ChromeIdentityApi = {
  getAuthToken?: (details: { interactive: boolean }) => Promise<string | { token?: string }>;
  removeCachedAuthToken?: (details: { token: string }) => Promise<void>;
};

function getChromeIdentity(): ChromeIdentityApi | undefined {
  return (globalThis as { chrome?: { identity?: ChromeIdentityApi } }).chrome?.identity;
}

/** 当前运行环境是否具备 Chrome 原生 identity.getAuthToken 且 manifest 已配置 oauth2.client_id。 */
export function hasChromeGoogleOAuth(): boolean {
  const idApi = getChromeIdentity();
  if (!idApi || typeof idApi.getAuthToken !== 'function') return false;
  try {
    const manifest = browser.runtime?.getManifest?.() as { oauth2?: { client_id?: string } } | undefined;
    return Boolean(manifest?.oauth2?.client_id);
  } catch {
    return false;
  }
}

/** 是否默认推荐走 Chrome 原生授权（排除不支持 getAuthToken 的 Edge / Brave / Firefox / Opera）。 */
export function prefersChromeGoogleOAuth(): boolean {
  if (!hasChromeGoogleOAuth()) return false;
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  if (/\b(Edg|EdgA|EdgiOS|OPR|Firefox)\//.test(ua)) return false;
  if (typeof navigator !== 'undefined' && 'brave' in navigator) return false;
  return true;
}

/** 通过 Chrome 原生 identity.getAuthToken 获取 Google Drive access_token。 */
export async function getChromeGoogleToken(interactive: boolean): Promise<string> {
  const idApi = getChromeIdentity();
  if (!idApi?.getAuthToken) {
    throw new Error('当前浏览器不支持 Chrome 一键授权，请切换「自定义 OAuth 凭据」');
  }
  const res = await idApi.getAuthToken({ interactive });
  const token = typeof res === 'string' ? res : res?.token;
  if (!token) {
    throw new Error(interactive ? '未获取到 Google 授权令牌' : 'Google 账号尚未在本浏览器授权');
  }
  return token;
}

/** 清除 Chrome 缓存的失效 access_token（遇到 401 或重新授权时调用）。 */
export async function removeChromeGoogleToken(token: string): Promise<void> {
  const idApi = getChromeIdentity();
  if (!idApi?.removeCachedAuthToken || !token) return;
  await idApi.removeCachedAuthToken({ token });
}

/** Chrome 原生交互式授权 Google Drive；forceRefresh 时先清旧缓存令牌。 */
export async function authorizeGoogleChrome(opts?: { forceRefresh?: boolean }): Promise<void> {
  if (!hasChromeGoogleOAuth()) {
    throw new Error('当前浏览器不支持 Chrome 一键授权，请切换「自定义 OAuth 凭据」');
  }
  if (opts?.forceRefresh) {
    try {
      const cached = await getChromeGoogleToken(false);
      await removeChromeGoogleToken(cached);
    } catch {
      /* 无缓存令牌可直接忽略 */
    }
  }
  try {
    await getChromeGoogleToken(true);
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    if (/not supported|custom uri|not available|canceled|cancelled/i.test(m)) {
      throw new Error(
        /canceled|cancelled/i.test(m)
          ? '授权已取消'
          : `当前浏览器不支持 Chrome 一键授权（${m}），请切换「自定义 OAuth 凭据」`,
      );
    }
    throw new Error(m || 'Google 授权失败');
  }
}

function base64url(bytes: Uint8Array): string {
  return toB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64url(randomBytes(32));
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', encodeUtf8(verifier) as unknown as BufferSource),
  );
  return { verifier, challenge: base64url(digest) };
}

interface OAuthErr {
  error?: string;
  error_description?: string;
}

/** 走交互式授权拿到 refresh_token；client_id 用户自带。 */
export async function authorizeDrive(
  type: DriveKind,
  clientId: string,
  clientSecret?: string,
): Promise<{ refreshToken: string }> {
  const ep = ENDPOINTS[type];
  const redirectUri = browser.identity.getRedirectURL();
  const { verifier, challenge } = await pkce();

  const url = new URL(ep.auth);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', ep.scope);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  for (const [k, v] of Object.entries(ep.extraAuth)) url.searchParams.set(k, v);

  const redirect = await browser.identity.launchWebAuthFlow({
    url: url.toString(),
    interactive: true,
  });
  if (!redirect) throw new Error('授权已取消');

  const params = new URL(redirect).searchParams;
  const code = params.get('code');
  if (!code) {
    throw new Error(params.get('error_description') || params.get('error') || '未取得授权码');
  }

  const body = new URLSearchParams({
    client_id: clientId,
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });
  if (clientSecret) body.set('client_secret', clientSecret);

  const r = await fetch(ep.token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const j = (await r.json()) as OAuthErr & { refresh_token?: string };
  if (!r.ok || !j.refresh_token) {
    throw new Error(j.error_description || j.error || '换取令牌失败（未返回 refresh_token）');
  }
  return { refreshToken: j.refresh_token };
}

/** 用 refresh_token 换取短期 access_token。 */
export async function refreshAccessToken(
  type: DriveKind,
  clientId: string,
  refreshToken: string,
  clientSecret?: string,
): Promise<{ accessToken: string; expiresInMs: number }> {
  const ep = ENDPOINTS[type];
  const body = new URLSearchParams({
    client_id: clientId,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });
  if (type === 'onedrive') body.set('scope', ep.scope);
  if (clientSecret) body.set('client_secret', clientSecret);

  const r = await fetch(ep.token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const j = (await r.json()) as OAuthErr & { access_token?: string; expires_in?: number };
  if (!r.ok || !j.access_token) {
    if (j.error === 'invalid_client' || j.error === 'unauthorized_client' || j.error === 'invalid_grant') {
      throw new Error('OAuth 凭据或授权已失效，请编辑该同步目标并重新授权');
    }
    throw new Error(j.error_description || j.error || '刷新令牌失败，请重新授权');
  }
  return { accessToken: j.access_token, expiresInMs: (j.expires_in ?? 3600) * 1000 };
}
