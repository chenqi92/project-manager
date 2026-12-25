// ---------------------------------------------------------------------------
// 填充安全：严格 origin 匹配 + 一次性注入的填充函数。
// 关键安全决策：
//  - 只在「页面 origin 与条目 URL 的 origin 完全一致」时才允许填充（scheme+host+port）。
//    绝不模糊匹配、绝不放宽到子域 / eTLD+1（这是真实世界里最常见的被钓鱼方式）。
//  - 选择哪个账号由用户在扩展自己的 UI(popup) 里点选，避免页面内注入选择器被点击劫持。
//  - 默认不自动提交；仅当用户在设置里显式开启时，才在填充后提交。
// ---------------------------------------------------------------------------

import type { LinkMatchMode, PlatformLink } from './types';

export function getOrigin(url: string): string | null {
  try {
    const u = new URL(url);
    // 只认 http(s)：凭据填充/授权只对网页有意义，file:// chrome:// 等一律视为无效，
    // 避免后续对不可授权的 scheme 申请权限报错或误打开标签页。
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.origin;
  } catch {
    return null;
  }
}

/** 精确 origin 匹配（scheme + host + port 全部一致）。 */
export function originsMatch(entryUrl: string, pageUrl: string): boolean {
  const a = getOrigin(entryUrl);
  const b = getOrigin(pageUrl);
  return a !== null && b !== null && a === b;
}

function parseHttpUrl(url: string): URL | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u;
  } catch {
    return null;
  }
}

const BARE_HOST_URL_RE =
  /^(localhost|(\d{1,3}\.){3}\d{1,3}|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(:\d+)?(\/.*|\?.*|#.*)?$/i;

const PRIVATE_OR_LOCAL_HOST_RE =
  /^(localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?(\/|\?|#|$)/i;

/**
 * 规范化用户手填的链接地址：已带协议的保持原样；缺协议的裸域名/IP 自动补全
 * http://（localhost/内网 IP）或 https://（其它域名），避免手填裸域名永远匹配不到网站。
 */
export function normalizeLinkUrl(raw: string): string {
  const s = (raw ?? '').trim();
  if (!s || /^[a-z][a-z0-9+.-]*:/i.test(s) || /\s/.test(s)) return s;
  if (!BARE_HOST_URL_RE.test(s)) return s;
  return (PRIVATE_OR_LOCAL_HOST_RE.test(s) ? 'http://' : 'https://') + s;
}

/**
 * 提取规范化主机（含非默认端口、小写、去掉前导 www.）：
 * 仅用于「静默名单比对」和「登录捕获识别已存站点/防重复保存」，不用于自动填充安全校验。
 */
export function canonicalHost(url: string): string | null {
  const u = parseHttpUrl(normalizeLinkUrl(url));
  if (!u) return null;
  const rawHost = u.hostname.toLowerCase().replace(/\.$/, '');
  const stripped =
    rawHost.startsWith('www.') && rawHost.slice(4).includes('.') ? rawHost.slice(4) : rawHost;
  return u.port ? `${stripped}:${u.port}` : stripped;
}

function pathPrefixMatches(prefix: string, current: string): boolean {
  const cleanPrefix = normalizePrefix(prefix || '/');
  const cleanCurrent = normalizePrefix(current || '/');
  if (cleanPrefix === '/') return true;
  return cleanCurrent === cleanPrefix || cleanCurrent.startsWith(cleanPrefix + '/');
}

function normalizePrefix(value: string): string {
  return value.length > 1 && value.endsWith('/') ? value.slice(0, -1) : value;
}

/** 链接 URL 与页面 URL 的匹配。origin 为旧行为；路径模式用于同域同端口下区分多个系统。 */
export function linkUrlMatches(
  entryUrl: string,
  pageUrl: string,
  mode: LinkMatchMode = 'origin',
): boolean {
  const entry = parseHttpUrl(entryUrl);
  const page = parseHttpUrl(pageUrl);
  if (!entry || !page || entry.origin !== page.origin) return false;
  if (mode === 'origin') return true;
  if (mode === 'exact-url') {
    return entry.pathname === page.pathname && entry.search === page.search && entry.hash === page.hash;
  }
  const pathOk = pathPrefixMatches(entry.pathname, page.pathname);
  const hashOk = !entry.hash || pathPrefixMatches(entry.hash, page.hash);
  return pathOk && hashOk;
}

export function linkMatchesUrl(
  link: Pick<PlatformLink, 'url' | 'urls' | 'matchMode'>,
  pageUrl: string,
): string | null {
  const mode = link.matchMode ?? 'origin';
  return [link.url, ...(link.urls ?? [])]
    .map((u) => u.trim())
    .filter(Boolean)
    .find((url) => linkUrlMatches(url, pageUrl, mode)) ?? null;
}

export type CaptureLinkMatchTier = 'exact' | 'same-origin' | 'equivalent-host';

/**
 * 登录捕获专用的「已存网站识别」：
 *  1. exact：完全满足链接匹配模式（含 path-prefix / exact-url）
 *  2. same-origin：同 origin（解决 path-prefix/exact-url 链接在 /login 登录被当成新站重复存）
 *  3. equivalent-host：同规范化 host（解决 www. 与裸域、http→https、手填缺协议 URL 导致重复存）
 * 绝不跨任意子域（如 a.example.com 与 b.example.com 不匹配）。
 */
export function linkMatchesCapture(
  link: Pick<PlatformLink, 'url' | 'urls' | 'matchMode'>,
  pageUrl: string,
): CaptureLinkMatchTier | null {
  if (linkMatchesUrl(link, pageUrl)) return 'exact';
  const page = parseHttpUrl(pageUrl);
  if (!page) return null;
  const pageCanon = canonicalHost(pageUrl);
  const urls = [link.url, ...(link.urls ?? [])].map((u) => u.trim()).filter(Boolean);
  for (const raw of urls) {
    const entry = parseHttpUrl(normalizeLinkUrl(raw));
    if (entry && entry.origin === page.origin) return 'same-origin';
  }
  if (pageCanon) {
    for (const raw of urls) {
      if (canonicalHost(raw) === pageCanon) return 'equivalent-host';
    }
  }
  return null;
}

export interface FillResult {
  ok: boolean;
  reason?: string;
  submitted?: boolean;
  submitSkipped?: boolean;
  /** 顶层没找到密码框、但检测到登录表单在某个跨域 iframe 里时，回报该 iframe 的 origin。 */
  loginFrameOrigin?: string;
}

/**
 * 取可注册域（eTLD+1）的粗略实现：处理常见的二级公共后缀（com.cn / co.uk 等）。
 * 没有内置公共后缀表，够「同主域 iframe 填充」判断用即可。IP / 含端口的主机原样返回。
 */
export function registrableDomain(host: string): string {
  const h = (host || '').toLowerCase().replace(/\.$/, '');
  if (!h || h.includes(':') || /^\d+(\.\d+){3}$/.test(h) || h === 'localhost') return h;
  const parts = h.split('.');
  if (parts.length <= 2) return h;
  const twoLevel = new Set([
    'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn',
    'co.uk', 'org.uk', 'gov.uk', 'ac.uk',
    'com.hk', 'com.tw', 'com.sg', 'com.au', 'co.nz', 'co.jp', 'com.jp',
  ]);
  return twoLevel.has(parts.slice(-2).join('.'))
    ? parts.slice(-3).join('.')
    : parts.slice(-2).join('.');
}

/** 两个 origin 是否同主域（同协议 + 同 eTLD+1）。用于判断内嵌登录 iframe 是否可信。 */
export function isSameSite(originA: string, originB: string): boolean {
  try {
    const a = new URL(originA);
    const b = new URL(originB);
    return a.protocol === b.protocol && registrableDomain(a.hostname) === registrableDomain(b.hostname);
  } catch {
    return false;
  }
}

/**
 * 注入到目标页面执行的填充函数。必须自包含、不引用任何外部作用域
 * （会被 chrome.scripting.executeScript 序列化后在页面里运行）。
 * 只填值并派发 input/change 事件，不点击提交。
 * tenant：多租户系统登录页的租户 / 企业 / 域字段值（可选，账号存了才会填）。
 * accountId：用于「先账号后密码」两级登录页：无密码框时填账号并武装自动续填，
 * 内容脚本在密码步自动填密码并提交（空串表示不武装续填）。
 */
export function fillCredentialsInPage(
  username: string,
  password: string,
  submit = false,
  site?: string,
  tenant?: string,
  accountId = '',
): FillResult {
  // 跨 frame 注入（allFrames）时的同主域护栏：site 为「允许填充的可注册域(eTLD+1)」。
  // 只在当前 frame 的主机等于该域或其子域时才填，避免被一起注入的无关 iframe
  //（广告 / 统计 / 第三方登录）误填导致凭据泄露。site 为空表示单顶层填充（调用方已校验来源）。
  if (site) {
    const h = location.hostname.toLowerCase();
    if (h !== site && !h.endsWith('.' + site)) {
      return { ok: false, reason: 'frame-not-allowed' };
    }
  }
  const visible = (el: Element): boolean => {
    let current: HTMLElement | null = el as HTMLElement;
    while (current) {
      const style = getComputedStyle(current);
      if (
        current.hidden ||
        current.getAttribute('aria-hidden') === 'true' ||
        style.visibility === 'hidden' ||
        style.display === 'none' ||
        style.opacity === '0'
      )
        return false;
      current = current.parentElement;
    }
    const r = (el as HTMLElement).getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };

  const setValue = (el: HTMLInputElement | HTMLSelectElement, value: string): void => {
    const proto = Object.getPrototypeOf(el) as object;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    desc?.set ? desc.set.call(el, value) : (el.value = value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };

  const fieldText = (el: HTMLInputElement): string =>
    [
      el.name,
      el.id,
      el.autocomplete,
      el.inputMode,
      el.placeholder,
      el.getAttribute('aria-label') ?? '',
      el.getAttribute('data-testid') ?? '',
      el.getAttribute('title') ?? '',
      el.closest('label')?.textContent ?? '',
      el.parentElement?.textContent ?? '',
    ]
      .join(' ')
      .toLowerCase();

  // 只把明确的验证码组件标识当作挑战信号。slide 既是滑块验证码用词，也是页面入场动画
  // （如 animate-slide-in-up）的常用类名，不能单独作为判断依据。
  const CHALLENGE_ATTRIBUTE_RE =
    /(?:captcha|recaptcha|hcaptcha|turnstile|geetest|(?:^|[\s_:/.-])(?:verify|verification|slider|swipe|drag)(?:$|[\s_:/.-])|验证码|校验码|图形码|滑块|人机验证|安全验证)/i;
  const CHALLENGE_TEXT_RE =
    /(?:captcha|human\s+verification|security\s+verification|slide\s+to\s+(?:verify|unlock)|drag\s+to\s+(?:verify|unlock)|验证码|校验码|图形码|滑块|滑动|拖动|拖拽|向右滑|人机验证|安全验证)/i;

  const challengeAttributeText = (el: HTMLElement): string =>
    [
      el.id,
      el.className,
      el.getAttribute('name') ?? '',
      el.getAttribute('src') ?? '',
      el.getAttribute('alt') ?? '',
      el.getAttribute('title') ?? '',
      el.getAttribute('aria-label') ?? '',
      el.getAttribute('data-sitekey') ?? '',
    ]
      .join(' ')
      .toLowerCase();

  // 只读取元素自身的直接文本，避免可见的表单容器把 display:none 验证码子树中的文案
  // 合并进 textContent，造成「验证码尚未弹出」的误判。
  const directText = (el: HTMLElement): string =>
    Array.from(el.childNodes)
      .filter((node) => node.nodeType === 3)
      .map((node) => node.textContent ?? '')
      .join(' ')
      .trim();

  const formHasCaptchaMedia = (root: ParentNode): boolean =>
    Array.from(root.querySelectorAll<HTMLElement>('img, canvas, svg')).some(
      (el) => visible(el) && CHALLENGE_ATTRIBUTE_RE.test(challengeAttributeText(el)),
    );

  const hasVerificationChallenge = (root: ParentNode): boolean => {
    const attributeMatch = Array.from(
      root.querySelectorAll<HTMLElement>(
        '[class], [id], [data-sitekey], [aria-label], [title], iframe, img, canvas, svg',
      ),
    ).some(
      (el) => visible(el) && CHALLENGE_ATTRIBUTE_RE.test(challengeAttributeText(el)),
    );
    if (attributeMatch) return true;

    return Array.from(
      root.querySelectorAll<HTMLElement>('div, span, p, label, strong, h1, h2, h3, h4'),
    ).some((el) => visible(el) && CHALLENGE_TEXT_RE.test(directText(el)));
  };

  const isVerificationField = (
    el: HTMLInputElement,
    formScope: ParentNode,
    userEl: HTMLInputElement | null,
    passwordEl: HTMLInputElement,
  ): boolean => {
    if (el === userEl || el === passwordEl || !visible(el) || el.disabled || el.readOnly) return false;
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (['password', 'hidden', 'submit', 'button', 'checkbox', 'radio'].includes(type)) return false;
    if (el.autocomplete === 'one-time-code') return true;
    const text = fieldText(el);
    if (/(captcha|verify|verification|auth.?code|security.?code|check.?code|\bcode\b|otp|totp|mfa|2fa|验证码|校验码|验证|动态码|图形码|图片验证码|短信码)/i.test(text))
      return true;
    const max = el.maxLength;
    const shortNumeric =
      (max > 0 && max <= 8) ||
      el.inputMode === 'numeric' ||
      type === 'number' ||
      type === 'tel';
    return shortNumeric && formHasCaptchaMedia(formScope);
  };

  // 找到「真正的登录按钮」并像用户一样点击它，触发站点自己的点击处理（弹验证码 / AJAX 登录）。
  // 很多组件库（如 element-ui）的登录按钮渲染成 <button type="button">，严格的提交选择器匹配不到，
  // 旧逻辑会退回 form.requestSubmit() 触发「原生表单提交→整页刷新」，恰好打断站点「点击后才弹滑动
  // 验证码」的处理而陷入死循环。这里优先按文案/类名定位登录按钮，匹配不到才退回严格选择器。
  const submitTarget = (formScope: ParentNode): HTMLElement | null => {
    const usable = (el: Element | null): el is HTMLElement =>
      !!el && visible(el) && !(el as HTMLButtonElement).disabled;
    const loginRe = /(登\s*录|登\s*陆|sign\s*in|log\s*in|^\s*login\s*$|提交|确\s*定|continue|继续|下一步|next)/i;
    const negRe = /(注册|sign\s*up|register|忘记|忘記|forgot|找回|reset|重置|取消|cancel|扫码|二维码|第三方|其它|其他|切换|change)/i;
    // 类名/ID 惯用的「登录/下一步按钮」名，给纯图标按钮（无文字）兜底：有些站点（如群晖 DSM）
    // 的登录按钮是 <div role="button" class="login-btn">，禁用时靠 aria-label，一旦填了账号被启用
    // 连 aria-label 都去掉，变成完全无文字——只能靠类名识别。
    const loginClassRe = /(login-?btn|btn-?login|loginbtn|signin-?btn|btn-?signin|login-?submit|submit-?login|next-?btn|btn-?next)/i;
    const negClassRe = /(register|sign-?up|signup|forgot|reset|cancel|qrcode|third)/i;
    const scan = (scope: ParentNode): { best: HTMLElement | null; score: number } => {
      let best: HTMLElement | null = null;
      let bestScore = 0;
      for (const el of scope.querySelectorAll<HTMLElement>(
        'button, input[type="button"], [role="button"], a',
      )) {
        if (!usable(el)) continue;
        const meta = `${el.className} ${el.id}`;
        if (negClassRe.test(meta)) continue;
        const text = (
          (el as HTMLInputElement).value ||
          el.textContent ||
          el.getAttribute('aria-label') ||
          el.getAttribute('title') ||
          ''
        )
          .replace(/\s+/g, ' ')
          .trim();
        if (text.length > 24 || (text && negRe.test(text))) continue;
        let score = 0;
        if (text && loginRe.test(text)) score += 5;
        if (/(login|signin|sign-in|submit|primary|btn-login|loginbtn)/i.test(meta)) score += 3;
        // 无文字但类名/ID 明确是登录按钮：按强匹配对待（群晖等图标按钮启用后无 aria-label）。
        if (!text && loginClassRe.test(meta)) score += 5;
        if (el.tagName === 'BUTTON') score += 1;
        if (score > bestScore) {
          bestScore = score;
          best = el;
        }
      }
      return { best, score: bestScore };
    };
    const strict =
      Array.from(
        formScope.querySelectorAll<HTMLElement>(
          'button[type="submit"], input[type="submit"], button:not([type])',
        ),
      ).find(usable) ?? null;
    // 先在给定作用域（通常是表单）里找明确的登录按钮；找不到时扩大到整个文档再找一次——
    // 群晖 DSM 等把登录按钮放在 <form> 之外，只按表单作用域永远看不到它。
    let { best, score } = scan(formScope);
    if (score < 5 && formScope !== document) {
      const wider = scan(document);
      if (wider.score > score) ({ best, score } = wider);
    }
    // 文案够明确（含「登录」类词）或类名明确才点该按钮；否则退回严格提交按钮（可能为 null）。
    return score >= 5 ? best : strict;
  };

  // 穿透 open Shadow DOM 查询，兼容 Web Components 登录页。
  const queryAllDeep = <T extends Element>(root: ParentNode, selector: string, depth = 0): T[] => {
    const out = Array.from(root.querySelectorAll<T>(selector));
    if (depth >= 4) return out;
    for (const el of root.querySelectorAll('*')) {
      if ((el as HTMLElement).shadowRoot) {
        out.push(...queryAllDeep<T>((el as HTMLElement).shadowRoot!, selector, depth + 1));
      }
    }
    return out;
  };

  // 无 <form> 标签时向上寻找最近的逻辑登录容器，避免退化到整个 document 把页头语言下拉/全局搜索框卷入。
  const logicalFormScope = (anchor: HTMLElement): ParentNode => {
    if ((anchor as HTMLInputElement).form) return (anchor as HTMLInputElement).form!;
    const dialog = anchor.closest('[role="dialog"], dialog, .modal, .el-dialog, .ant-modal, .arco-modal');
    let cur: HTMLElement | null = anchor.parentElement;
    let best: HTMLElement | null = null;
    for (let i = 0; i < 8 && cur && cur !== document.body && cur !== document.documentElement; i++) {
      const inputs = Array.from(cur.querySelectorAll('input:not([type="hidden"]), select, textarea')).filter(visible);
      if (inputs.length > 9) break;
      const hasAction = Boolean(
        cur.querySelector('button, input[type="submit"], input[type="button"], [role="button"], a'),
      );
      if (inputs.length >= 2 || (inputs.length >= 1 && hasAction)) {
        best = cur;
        if (/login|signin|sign-in|auth|form|card|box|panel/i.test(`${cur.className} ${cur.id}`)) break;
      }
      if (cur === dialog) break;
      cur = cur.parentElement;
    }
    return best ?? dialog ?? document;
  };

  const nonUserSecretRe =
    /(api[\s_.-]?key|secret[\s_.-]?key|access[\s_.-]?key|app[\s_.-]?secret|client[\s_.-]?secret|private[\s_.-]?key|webhook|access[\s_.-]?token|refresh[\s_.-]?token|bot[\s_.-]?token|smtp|redis|mysql|postgres|pgsql|mongo|jdbc|datasource|db[\s_.-]?pass|oss|minio|s3[\s_.-]?secret|cos[\s_.-]?secret|qiniu|ftp|sftp|ssh|proxy[\s_.-]?pass|keystore|cert[\s_.-]?pass|pay[\s_.-]?key|merchant[\s_.-]?key|接口密钥|访问密钥|应用密钥|私钥|令牌|数据库密码|连接密码|服务密码|代理密码|加密密钥|签名密钥|证书密码|支付密钥|商户密钥)/i;

  const rawPwFields = queryAllDeep<HTMLInputElement>(
    document,
    'input[type="password"]:not([disabled]):not([readonly])',
  ).filter((el) => visible(el) && !nonUserSecretRe.test(fieldText(el)));

  // 兼容点了「显示密码（小眼睛）」被切成 type="text" 的密码框。
  const revealedPwFields =
    rawPwFields.length > 0
      ? []
      : queryAllDeep<HTMLInputElement>(
          document,
          'input[type="text"]:not([disabled]):not([readonly]), input:not([type]):not([disabled]):not([readonly])',
        ).filter((el) => {
          if (!visible(el)) return false;
          const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
          if (ac === 'current-password' || ac === 'new-password') return true;
          const meta = `${el.name} ${el.id} ${el.placeholder} ${el.getAttribute('aria-label') || ''}`;
          const inPwWrapper = Boolean(
            el.closest('.ant-input-password, .n-input--password, [class*="password-input"], [class*="input-password"]'),
          );
          return (inPwWrapper || /^(?:login[_-]?)?(?:pass(?:word|wd)?|pwd)$/i.test(el.name || el.id)) && !nonUserSecretRe.test(meta);
        });

  const pwFields = rawPwFields.length > 0 ? rawPwFields : revealedPwFields;
  const pw = pwFields[0];
  if (!pw) {
    // 「先账号后密码」两级登录页第一步：本页没有密码框，但有账号框时，先填账号，
    // submit 时点「下一步/登录」推进到密码步，并写入自动续填标记——内容脚本会在密码步
    // （同页揭示或跳转新页）自动填密码并提交，避免直接报「没找到密码输入框」。
    if (username) {
      const skipRe =
        /(tenant|租户|企业|公司|单位|机构|组织|部门|团队|工作区|商户|院校|学校|域名|域账号|登录域|domain|realm|company|corp\b|enterprise|institution|organization|organisation|department|dept\b|workspace|merchant|unit\b|team\b|school|agency|\borg|search|query|keyword|验证码|验证|code|otp|totp)/i;
      const userCands = Array.from(
        document.querySelectorAll<HTMLInputElement>(
          'input[type="text"], input[type="email"], input[type="tel"], input:not([type])',
        ),
      ).filter((el) => el.type !== 'password' && visible(el) && !el.disabled && !el.readOnly);
      const fieldMeta = (el: HTMLInputElement): string =>
        [el.name, el.id, el.autocomplete, el.placeholder, el.getAttribute('aria-label') ?? '']
          .join(' ')
          .toLowerCase();
      const userEl = userCands.find((el) => !skipRe.test(fieldMeta(el))) ?? userCands[0];
      if (userEl) {
        setValue(userEl, username);
        if (submit) {
          if (accountId) {
            // eTLD+1（与内容脚本 siteOf 同口径）：自动续填流程按同主域延续到密码步。
            const registrableHost = (host: string): string => {
              const h = (host || '').toLowerCase().replace(/\.$/, '');
              if (!h || h.includes(':') || /^\d+(\.\d+){3}$/.test(h) || h === 'localhost') return h;
              const p = h.split('.');
              if (p.length <= 2) return h;
              const two = new Set([
                'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn',
                'co.uk', 'org.uk', 'gov.uk', 'ac.uk',
                'com.hk', 'com.tw', 'com.sg', 'com.au', 'co.nz', 'co.jp', 'com.jp',
              ]);
              return two.has(p.slice(-2).join('.')) ? p.slice(-3).join('.') : p.slice(-2).join('.');
            };
            try {
              sessionStorage.setItem(
                'pemAutoFlow',
                JSON.stringify({
                  accountId,
                  site: registrableHost(location.hostname),
                  ts: Date.now(),
                  step: 1,
                  lastSurface: 'username',
                  lastActionAt: Date.now(),
                }),
              );
            } catch {
              /* 忽略隐私模式下的 sessionStorage 失败 */
            }
          }
          setTimeout(() => {
            const scope = userEl.form ?? document;
            const target = submitTarget(scope);
            if (target) target.click();
            else if (userEl.form && typeof userEl.form.requestSubmit === 'function')
              userEl.form.requestSubmit();
            else
              userEl.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }),
              );
          }, 180);
          return { ok: true, submitted: true, reason: '已填账号，正在进入密码步' };
        }
        userEl.focus();
        return { ok: true, reason: '已填账号，请继续到密码输入步' };
      }
    }
    // 顶层文档没有密码框：登录表单很可能在跨域 iframe 里（如阿里云 passport.aliyun.com），
    // 注入到顶层 frame 看不到它。检测一下并给出可操作的提示，而不是笼统的「没找到」。
    const loginFrameOrigin = Array.from(document.querySelectorAll('iframe'))
      .filter((f) =>
        /(login|passport|sso|auth|signin|sign-in|havana|ulogin|account|oauth)/i.test(
          `${f.id} ${f.name} ${f.src}`,
        ),
      )
      .map((f) => {
        try {
          return new URL(f.src, location.href).origin;
        } catch {
          return '';
        }
      })
      .find((o) => o && o !== location.origin);
    return {
      ok: false,
      reason: loginFrameOrigin
        ? `登录框在内嵌网页（${loginFrameOrigin}）里`
        : '页面上没找到密码输入框',
      loginFrameOrigin: loginFrameOrigin || undefined,
    };
  }

  // 租户 / 企业 / 域字段：兼容 tenantName / tenantId、隐藏字段、原生 select，
  // 以及 Ant Design / Element / Naive UI 等组件库渲染的自定义下拉。
  const tenantRe = /(tenant|租户|企业|公司|单位|机构|组织|部门|团队|工作区|商户|院校|学校|域名|域账号|登录域|domain|realm|company|corp\b|enterprise|institution|organization|organisation|department|dept\b|workspace|merchant|unit\b|team\b|school|agency|\borg)/i;
  const customSelectRoot =
    '.ant-select, .el-select, .el-cascader, .n-select, .n-cascader, .n-base-selection, .ivu-select, .arco-select, .semi-select, .t-select, .p-select, .p-dropdown, .v-select, .q-select, .select2-container, .react-select__control, [data-slot="select-trigger"]';
  const customSelectQuery = `${customSelectRoot}, [role="combobox"], [aria-haspopup="listbox"]`;
  const cleanTenantText = (value: unknown): string => String(value ?? '').replace(/\s+/g, ' ').trim();
  const tenantFieldText = (el: HTMLElement): string => {
    const input = el as HTMLInputElement;
    const parts = [
      input.name ?? '',
      el.id,
      input.autocomplete ?? '',
      input.placeholder ?? '',
      el.getAttribute('aria-label') ?? '',
      el.getAttribute('title') ?? '',
      el.getAttribute('data-field') ?? '',
      el.getAttribute('data-name') ?? '',
      el.getAttribute('data-testid') ?? '',
      typeof el.className === 'string' ? el.className : '',
      el.closest('label')?.textContent ?? '',
    ];
    for (const label of Array.from(input.labels ?? [])) parts.push(label.textContent ?? '');
    if (el.id) {
      const explicit = Array.from(document.querySelectorAll<HTMLLabelElement>('label[for]')).find(
        (label) => label.htmlFor === el.id,
      );
      if (explicit) parts.push(explicit.textContent ?? '');
    }
    for (const id of (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean)) {
      parts.push(document.getElementById(id)?.textContent ?? '');
    }
    const item = el.closest(
      '.form-item, .form-group, .field, .ant-form-item, .el-form-item, .n-form-item, .ivu-form-item, .arco-form-item',
    );
    const itemLabel = item?.querySelector<HTMLElement>(
      'label, .ant-form-item-label, .el-form-item__label, .n-form-item-label, .ivu-form-item-label, .arco-form-item-label',
    );
    if (itemLabel) parts.push(itemLabel.textContent ?? '');
    return parts.join(' ').toLowerCase();
  };
  const langControlRe =
    /(?:^|[\s_.:-])(?:lang|locale|language|i18n|theme|timezone)(?:$|[\s_.:-])|语言|简体|繁體|english|日本語/i;
  const isLangControl = (el: HTMLElement): boolean =>
    langControlRe.test(`${tenantFieldText(el)} ${(el.textContent ?? '').slice(0, 60)}`);
  const isTenantField = (el: HTMLElement): boolean =>
    !isLangControl(el) && tenantRe.test(tenantFieldText(el));

  const scope = logicalFormScope(pw);
  const allCandidates = queryAllDeep<HTMLInputElement>(
    scope,
    'input[type="text"], input[type="email"], input[type="tel"], input:not([type])',
  ).filter((el) => el !== pw && el.type !== 'password' && visible(el) && !el.disabled && !el.readOnly);

  const customSelectControls = (): HTMLElement[] => {
    const seen = new Set<HTMLElement>();
    const result: HTMLElement[] = [];
    for (const node of scope.querySelectorAll<HTMLElement>(customSelectQuery)) {
      const control = node.closest<HTMLElement>(customSelectRoot) ?? node;
      if (seen.has(control)) continue;
      seen.add(control);
      result.push(control);
    }
    return result;
  };
  const beforePassword = (el: HTMLElement): boolean =>
    Boolean(el.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING);
  const semanticTenantInput =
    allCandidates.find(isTenantField) ??
    Array.from(
      scope.querySelectorAll<HTMLInputElement>('input[type="number"], input[inputmode="numeric"]'),
    ).find((el) => visible(el) && isTenantField(el)) ??
    null;
  const semanticTenantSelect =
    Array.from(scope.querySelectorAll<HTMLSelectElement>('select')).find(
      (el) => visible(el) && isTenantField(el),
    ) ?? null;
  const semanticCustomTenant =
    customSelectControls().find((el) => visible(el) && isTenantField(el)) ?? null;
  const fallbackDropdowns = [
    ...Array.from(scope.querySelectorAll<HTMLSelectElement>('select')),
    ...customSelectControls(),
  ].filter(
    (el, index, all) =>
      all.indexOf(el) === index && visible(el) && beforePassword(el) && !isLangControl(el),
  );
  const fallbackTenantControl = fallbackDropdowns.length === 1 ? fallbackDropdowns[0]! : null;
  const tenantControl: HTMLElement | null =
    semanticCustomTenant ?? semanticTenantInput ?? semanticTenantSelect ?? fallbackTenantControl;

  // 用户名框：同一表单内、密码框之前最近的一个文本/邮箱/电话输入框（跳过租户框及其内部搜索框）。
  let userField: HTMLInputElement | null = null;
  const candidates = allCandidates.filter(
    (el) =>
      !isTenantField(el) &&
      el !== tenantControl &&
      !(tenantControl && tenantControl !== el && tenantControl.contains(el)),
  );
  for (const el of candidates) {
    const pos = el.compareDocumentPosition(pw);
    if (pos & Node.DOCUMENT_POSITION_FOLLOWING) userField = el; // el 在 pw 之前
  }
  if (!userField && candidates.length > 0) userField = candidates[0]!;
  // 没识别到租户控件时才退回旧行为；已确认是租户框时绝不能再被用户名覆盖。
  if (!userField && !tenantControl && allCandidates.length > 0) userField = allCandidates[0]!;

  let tenantSelectionPending = false;
  if (tenant) {
    const wanted = tenant.trim();
    if (tenantControl instanceof HTMLInputElement) {
      setValue(tenantControl, wanted);
    } else if (tenantControl instanceof HTMLSelectElement) {
      const option =
        Array.from(tenantControl.options).find((o) => o.value === wanted) ??
        Array.from(tenantControl.options).find(
          (o) => cleanTenantText(o.textContent).toLowerCase() === wanted.toLowerCase(),
        );
      if (option) setValue(tenantControl, option.value);
    } else if (tenantControl) {
      // 自定义下拉必须像用户一样展开并点击选项；直接改内部 input 通常只会改搜索词。
      const trigger =
        (tenantControl.matches('[role="combobox"], [aria-haspopup="listbox"], input')
          ? tenantControl
          : tenantControl.querySelector<HTMLElement>(
              '[role="combobox"], [aria-haspopup="listbox"], input, .ant-select-selector, .el-select__wrapper, .p-select-dropdown, .v-field, .q-field__control, .select2-selection',
            )) ?? tenantControl;
      const optionSelector =
        '[role="option"], .ant-select-item-option, .el-select-dropdown__item, .el-cascader-node, .n-base-select-option, .ivu-select-item, .arco-select-option, .semi-select-option, .p-select-option, .p-dropdown-item, .v-list-item, .q-item, .select2-results__option, .react-select__option, [data-slot="select-item"]';
      const optionScopes = (): ParentNode[] => {
        const result: ParentNode[] = [];
        for (const id of [
          trigger.getAttribute('aria-controls'),
          trigger.getAttribute('aria-owns'),
          tenantControl.getAttribute('aria-controls'),
          tenantControl.getAttribute('aria-owns'),
        ].filter(Boolean) as string[]) {
          const root = document.getElementById(id);
          if (root && !result.includes(root)) result.push(root);
        }
        result.push(document);
        return result;
      };
      const optionMatches = (option: HTMLElement): boolean => {
        const values = [
          option.getAttribute('data-value'),
          option.getAttribute('value'),
          option.getAttribute('title'),
          option.getAttribute('aria-label'),
          option.textContent,
        ]
          .map((value) => cleanTenantText(value).toLowerCase())
          .filter(Boolean);
        return values.includes(wanted.toLowerCase());
      };
      const chooseOption = (): boolean => {
        for (const root of optionScopes()) {
          const option = Array.from(root.querySelectorAll<HTMLElement>(optionSelector)).find(
            (candidate) => visible(candidate) && optionMatches(candidate),
          );
          if (!option) continue;
          option.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
          option.click();
          return true;
        }
        return false;
      };

      trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      trigger.click();
      if (!chooseOption()) {
        tenantSelectionPending = true;
        if (trigger instanceof HTMLInputElement && !trigger.readOnly) setValue(trigger, wanted);
        let attempts = 0;
        const retry = (): void => {
          if (chooseOption() || ++attempts >= 8) return;
          setTimeout(retry, 75);
        };
        setTimeout(retry, 0);
      }
    } else {
      // 仅有语义化隐藏字段的站点：至少同步其表单值，供原生提交读取。
      const hidden = Array.from(scope.querySelectorAll<HTMLInputElement>('input[type="hidden"]')).find(
        (el) => isTenantField(el),
      );
      if (hidden) setValue(hidden, wanted);
    }
  }
  if (userField && username) setValue(userField, username);
  setValue(pw, password);

  if (submit) {
    const verification = Array.from(
      scope.querySelectorAll<HTMLInputElement>('input:not([disabled]):not([readonly])'),
    ).find((el) => isVerificationField(el, scope, userField, pw) && !el.value.trim());
    if (verification) {
      verification.focus();
      return {
        ok: true,
        submitSkipped: true,
        reason: '检测到验证码，已填充账号密码，请输入验证码后手动登录',
      };
    }
    if (hasVerificationChallenge(scope)) {
      (userField ?? pw).focus();
      return {
        ok: true,
        submitSkipped: true,
        reason: '检测到验证码/人机验证，已填充账号密码，请完成验证后手动登录',
      };
    }
    // 稍等让前端框架处理完 input 事件再提交，提高成功率。
    setTimeout(() => {
      const currentPw = pw.isConnected
        ? pw
        : Array.from(
            document.querySelectorAll<HTMLInputElement>(
              'input[type="password"]:not([disabled]):not([readonly])',
            ),
          ).filter(visible)[0] ?? pw;
      const formScope = logicalFormScope(currentPw);
      const currentUser = userField?.isConnected ? userField : null;
      const delayedVerification = Array.from(
        formScope.querySelectorAll<HTMLInputElement>('input:not([disabled]):not([readonly])'),
      ).find((el) => isVerificationField(el, formScope, currentUser, currentPw) && !el.value.trim());
      if (delayedVerification) {
        delayedVerification.focus();
        return;
      }
      if (hasVerificationChallenge(formScope)) {
        (currentUser ?? currentPw).focus();
        return;
      }
      // 记下「本次确实自动提交了」：若提交后页面仍停在登录页（被点击后才弹出的滑动验证码
      // / 二次校验拦下），网页内助手据此把该来源切回「只填充不自动提交」，避免反复刷新死循环。
      try {
        sessionStorage.setItem(
          'pemAutoSubmitAt',
          JSON.stringify({ origin: location.origin, accountId, ts: Date.now() }),
        );
      } catch {
        /* 忽略隐私模式下的 sessionStorage 失败 */
      }
      // 优先「像用户一样点击真正的登录按钮」，让站点自己的处理器接管（弹验证码 / 发 AJAX）；
      // 只有完全找不到按钮时才退回原生提交 / 回车，尽量不触发整页刷新。
      const target = submitTarget(formScope);
      if (target) {
        target.click();
      } else if (currentPw.form && typeof currentPw.form.requestSubmit === 'function') {
        currentPw.form.requestSubmit();
      } else {
        currentPw.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }),
        );
      }
    }, tenantSelectionPending ? 700 : 180);
    return { ok: true, submitted: true };
  } else {
    pw.focus();
  }
  return { ok: true };
}

/** 注入到目标页面执行的用户名/账号单步填充函数。 */
export function fillUsernameInPage(username: string, submit = false): FillResult {
  const value = username.trim();
  if (!value) return { ok: false, reason: '用户名为空' };

  const visible = (el: Element): boolean => {
    const r = (el as HTMLElement).getBoundingClientRect();
    const s = getComputedStyle(el as HTMLElement);
    return (
      r.width > 0 &&
      r.height > 0 &&
      s.visibility !== 'hidden' &&
      s.display !== 'none'
    );
  };

  const setValue = (el: HTMLInputElement, next: string): void => {
    const proto = Object.getPrototypeOf(el) as object;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    desc?.set ? desc.set.call(el, next) : (el.value = next);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };

  const fields = Array.from(
    document.querySelectorAll<HTMLInputElement>(
      'input[type="text"]:not([disabled]):not([readonly]), input[type="email"]:not([disabled]):not([readonly]), input[type="tel"]:not([disabled]):not([readonly]), input:not([type]):not([disabled]):not([readonly])',
    ),
  ).filter((el) => el.type !== 'password' && visible(el));

  const textOf = (el: HTMLInputElement): string =>
    [
      el.name,
      el.id,
      el.autocomplete,
      el.inputMode,
      el.placeholder,
      el.getAttribute('aria-label') ?? '',
      el.getAttribute('data-testid') ?? '',
      el.closest('label')?.textContent ?? '',
    ]
      .join(' ')
      .toLowerCase();

  const nonLoginRe = /(search|query|keyword|filter|验证码|验证|code|otp|totp|tenant|租户|企业|公司|单位|机构|组织|域名|domain|realm)/i;

  const score = (el: HTMLInputElement): number => {
    const text = textOf(el);
    let n = 0;
    if (document.activeElement === el) n += 8;
    if (el.autocomplete === 'username' || el.autocomplete === 'email') n += 10;
    if (el.type === 'email') n += 6;
    if (/(user|username|email|account|login|phone|mobile|apple.?id|staff|emp|uid|member|账号|账户|邮箱|邮件|手机|电话|用户名|工号|学号|员工号)/i.test(text)) n += 6;
    if (nonLoginRe.test(text)) n -= 8;
    return n;
  };

  const nonNoiseFields = fields.filter((el) => !nonLoginRe.test(textOf(el)));
  const target =
    fields
      .map((el) => ({ el, score: score(el) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)[0]?.el ??
    (nonNoiseFields.length === 1 ? nonNoiseFields[0] : undefined);

  if (!target) return { ok: false, reason: '页面上没找到用户名输入框' };
  setValue(target, value);
  if (submit) submitNear(target);
  else target.focus();
  return { ok: true };

  function submitNear(el: HTMLInputElement): void {
    setTimeout(() => {
      const scope: ParentNode = el.form ?? document;
      const target = stepButton(scope);
      if (target) target.click();
      else if (el.form && typeof el.form.requestSubmit === 'function') el.form.requestSubmit();
      else el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
    }, 180);
  }

  // 与 fillCredentialsInPage.submitTarget 同策略：优先点真正的「下一步/登录」按钮（含组件库渲染成
  // type=button 的按钮），匹配不到才退回原生提交——否则多步登录第一步（账号→下一步）无法前进。
  function stepButton(scope: ParentNode): HTMLElement | null {
    const usable = (x: Element | null): x is HTMLElement =>
      !!x && visible(x) && !(x as HTMLButtonElement).disabled;
    const yes = /(登\s*录|登\s*陆|sign\s*in|log\s*in|^\s*login\s*$|提交|确\s*定|continue|继续|下一步|next)/i;
    const no = /(注册|sign\s*up|register|忘记|忘記|forgot|找回|reset|重置|取消|cancel|扫码|二维码|第三方|其它|其他|切换|change)/i;
    const yesClass = /(login-?btn|btn-?login|loginbtn|signin-?btn|btn-?signin|login-?submit|submit-?login|next-?btn|btn-?next)/i;
    const noClass = /(register|sign-?up|signup|forgot|reset|cancel|qrcode|third)/i;
    const scan = (root: ParentNode): { best: HTMLElement | null; score: number } => {
      let best: HTMLElement | null = null;
      let bestScore = 0;
      for (const x of root.querySelectorAll<HTMLElement>(
        'button, input[type="button"], [role="button"], a',
      )) {
        if (!usable(x)) continue;
        const meta = `${x.className} ${x.id}`;
        if (noClass.test(meta)) continue;
        const t = (
          (x as HTMLInputElement).value ||
          x.textContent ||
          x.getAttribute('aria-label') ||
          x.getAttribute('title') ||
          ''
        )
          .replace(/\s+/g, ' ')
          .trim();
        if (t.length > 24 || (t && no.test(t))) continue;
        let s = 0;
        if (t && yes.test(t)) s += 5;
        if (/(login|signin|sign-in|submit|primary|next|btn-login|loginbtn)/i.test(meta)) s += 3;
        // 无文字但类名/ID 明确是登录/下一步按钮：按强匹配对待（群晖等图标按钮启用后无 aria-label）。
        if (!t && yesClass.test(meta)) s += 5;
        if (x.tagName === 'BUTTON') s += 1;
        if (s > bestScore) {
          bestScore = s;
          best = x;
        }
      }
      return { best, score: bestScore };
    };
    const strict =
      Array.from(
        scope.querySelectorAll<HTMLElement>(
          'button[type="submit"], input[type="submit"], button:not([type])',
        ),
      ).find(usable) ?? null;
    // 表单作用域里找不到明确按钮时，扩大到整个文档再找一次（群晖 DSM 等把按钮放在 <form> 之外）。
    let { best, score } = scan(scope);
    if (score < 5 && scope !== document) {
      const wider = scan(document);
      if (wider.score > score) ({ best, score } = wider);
    }
    return score >= 5 ? best : strict;
  }
}

/** 注入到目标页面执行的 TOTP/OTP 填充函数。 */
export function fillTotpInPage(code: string, submit = false): FillResult {
  const value = code.trim();
  if (!value) return { ok: false, reason: '验证码为空' };

  const visible = (el: Element): boolean => {
    const r = (el as HTMLElement).getBoundingClientRect();
    const s = getComputedStyle(el as HTMLElement);
    return (
      r.width > 0 &&
      r.height > 0 &&
      s.visibility !== 'hidden' &&
      s.display !== 'none'
    );
  };

  const setValue = (el: HTMLInputElement, next: string): void => {
    const proto = Object.getPrototypeOf(el) as object;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    desc?.set ? desc.set.call(el, next) : (el.value = next);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };

  const inputs = Array.from(
    document.querySelectorAll<HTMLInputElement>(
      'input:not([disabled]):not([readonly]), textarea:not([disabled]):not([readonly])',
    ),
  )
    .filter((el) => {
      const type = (el.getAttribute('type') || '').toLowerCase();
      return type !== 'password' && type !== 'hidden' && visible(el);
    })
    .filter((el): el is HTMLInputElement => el instanceof HTMLInputElement);

  const textOf = (el: HTMLInputElement): string =>
    [
      el.name,
      el.id,
      el.autocomplete,
      el.inputMode,
      el.placeholder,
      el.getAttribute('aria-label') ?? '',
      el.getAttribute('data-testid') ?? '',
    ]
      .join(' ')
      .toLowerCase();

  const bizCodeExcludeRe =
    /(invite|referr|promo|coupon|discount|gift|redeem|activation|serial|zip|postal|country|barcode|qrcode|org[_-]?code|dept[_-]?code|role[_-]?code|menu[_-]?code|dict[_-]?code|area[_-]?code|stock[_-]?code|邀请|推荐|优惠|折扣|兑换|激活|序列|卡密|区号|邮编|提取码|访问码|条码|二维码|图形验证|图片验证|算式|编码|编号|代码)/i;

  const score = (el: HTMLInputElement): number => {
    const text = textOf(el);
    if (bizCodeExcludeRe.test(text)) return -10;
    let n = 0;
    if (el.autocomplete === 'one-time-code') n += 10;
    if (el.inputMode === 'numeric' || el.type === 'tel' || el.type === 'number') n += 3;
    if (/(otp|totp|mfa|2fa|code|token|verify|verification|auth|验证码|验证|动态码|动态口令)/i.test(text)) n += 6;
    if ((el.maxLength > 0 && el.maxLength <= 10) || (el.size > 0 && el.size <= 10)) n += 1;
    return n;
  };

  const single = inputs
    .map((el) => ({ el, score: score(el) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)[0]?.el;

  if (single) {
    setValue(single, value);
    if (submit) submitNear(single);
    else single.focus();
    return { ok: true };
  }

  const boxes = inputs.filter((el) => {
    const max = el.maxLength;
    return (max === 1 || el.size === 1 || el.getAttribute('aria-label')?.match(/\d|digit/i)) && !el.value;
  });
  if (boxes.length >= value.length) {
    [...value].forEach((ch, i) => setValue(boxes[i]!, ch));
    const last = boxes[value.length - 1]!;
    if (submit) submitNear(last);
    else last.focus();
    return { ok: true };
  }

  return { ok: false, reason: '页面上没找到验证码输入框' };

  function submitNear(el: HTMLInputElement): void {
    setTimeout(() => {
      const scope: ParentNode = el.form ?? document;
      const target = stepButton(scope);
      if (target) target.click();
      else if (el.form && typeof el.form.requestSubmit === 'function') el.form.requestSubmit();
      else el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
    }, 180);
  }

  // 与 fillCredentialsInPage.submitTarget 同策略：优先点真正的「下一步/登录」按钮（含组件库渲染成
  // type=button 的按钮），匹配不到才退回原生提交——否则多步登录第一步（账号→下一步）无法前进。
  function stepButton(scope: ParentNode): HTMLElement | null {
    const usable = (x: Element | null): x is HTMLElement =>
      !!x && visible(x) && !(x as HTMLButtonElement).disabled;
    const yes = /(登\s*录|登\s*陆|sign\s*in|log\s*in|^\s*login\s*$|提交|确\s*定|continue|继续|下一步|next)/i;
    const no = /(注册|sign\s*up|register|忘记|忘記|forgot|找回|reset|重置|取消|cancel|扫码|二维码|第三方|其它|其他|切换|change)/i;
    const yesClass = /(login-?btn|btn-?login|loginbtn|signin-?btn|btn-?signin|login-?submit|submit-?login|next-?btn|btn-?next)/i;
    const noClass = /(register|sign-?up|signup|forgot|reset|cancel|qrcode|third)/i;
    const scan = (root: ParentNode): { best: HTMLElement | null; score: number } => {
      let best: HTMLElement | null = null;
      let bestScore = 0;
      for (const x of root.querySelectorAll<HTMLElement>(
        'button, input[type="button"], [role="button"], a',
      )) {
        if (!usable(x)) continue;
        const meta = `${x.className} ${x.id}`;
        if (noClass.test(meta)) continue;
        const t = (
          (x as HTMLInputElement).value ||
          x.textContent ||
          x.getAttribute('aria-label') ||
          x.getAttribute('title') ||
          ''
        )
          .replace(/\s+/g, ' ')
          .trim();
        if (t.length > 24 || (t && no.test(t))) continue;
        let s = 0;
        if (t && yes.test(t)) s += 5;
        if (/(login|signin|sign-in|submit|primary|next|btn-login|loginbtn)/i.test(meta)) s += 3;
        // 无文字但类名/ID 明确是登录/下一步按钮：按强匹配对待（群晖等图标按钮启用后无 aria-label）。
        if (!t && yesClass.test(meta)) s += 5;
        if (x.tagName === 'BUTTON') s += 1;
        if (s > bestScore) {
          bestScore = s;
          best = x;
        }
      }
      return { best, score: bestScore };
    };
    const strict =
      Array.from(
        scope.querySelectorAll<HTMLElement>(
          'button[type="submit"], input[type="submit"], button:not([type])',
        ),
      ).find(usable) ?? null;
    // 表单作用域里找不到明确按钮时，扩大到整个文档再找一次（群晖 DSM 等把按钮放在 <form> 之外）。
    let { best, score } = scan(scope);
    if (score < 5 && scope !== document) {
      const wider = scan(document);
      if (wider.score > score) ({ best, score } = wider);
    }
    return score >= 5 ? best : strict;
  }
}
