// 登录捕获内容脚本（纯 JS，放在 public/ 以免被 WXT 写进 manifest 的 host_permissions）。
// 只在用户授权过的站点由 background 通过 scripting.registerContentScripts 动态注册。
(() => {
  if (window.__PEM_CAPTURE_ACTIVE__) return;
  window.__PEM_CAPTURE_ACTIVE__ = true;

  let lastSent = 0;
  let lastSentKey = '';
  let successCheckUntil = 0;
  let successTimer = 0;
  let liveLoginDraft = null;
  let lastHref = location.href;

  const CHECK_DELAYS = [650, 1600, 3200, 6000, 10000];
  const DEFAULT_CHECK_WINDOW_MS = 45_000;
  const USERNAME_TTL_MS = 10 * 60_000;
  const USERNAME_CAPTURE_CACHE_MS = 90_000;
  const USERNAME_CACHE_KEY = 'pemLastLoginUsername';
  const knownPasswordInputs = new WeakSet();

  const visible = (el) => {
    let current = el;
    while (current && current.nodeType === 1) {
      const style = getComputedStyle(current);
      if (
        current.hidden ||
        current.getAttribute?.('aria-hidden') === 'true' ||
        style.visibility === 'hidden' ||
        style.display === 'none' ||
        style.opacity === '0'
      ) {
        return false;
      }
      current = current.parentElement || current.getRootNode?.()?.host || null;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };

  const queryAllDeep = (root, selector, depth = 0) => {
    const out = Array.from(root.querySelectorAll(selector));
    if (depth >= 4) return out;
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) {
        out.push(...queryAllDeep(el.shadowRoot, selector, depth + 1));
      }
    }
    return out;
  };

  const trackPasswordInputs = (root = document) => {
    for (const el of queryAllDeep(
      root,
      'input[type="password"], input[autocomplete="current-password"], input[autocomplete="new-password"]',
    )) {
      knownPasswordInputs.add(el);
    }
  };

  const passwordFields = () => {
    trackPasswordInputs();
    return queryAllDeep(document, 'input').filter((el) => {
      if (!visible(el) || el.disabled || el.readOnly) return false;
      if (el.type === 'password') return true;
      if (el.type === 'text' || !el.getAttribute('type')) {
        if (knownPasswordInputs.has(el)) return true;
        const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
        return ac === 'current-password' || ac === 'new-password';
      }
      return false;
    });
  };

  // auth(?!ors?\b) 放过 author/authors；认证限定身份/统一/登录认证，避免误伤「实名认证/企业认证」。
  const LOGIN_PAGE_RE =
    /(login|signin|sign-in|auth(?!ors?\b)|sso|oauth|openid|\bcas\b|passport|signup|sign-up|register|registration|create.?account|登录|登陆|(?:统一|身份|用户|登录|安全)认证|^认证(?:中心|平台|系统)?$|注册|创建账号|创建账户)/i;
  const CERT_FALSE_POSITIVE_RE = /(实名认证|企业认证|资质认证|商家认证|开发者认证|机构认证)/i;
  const ADMIN_AUTH_PATH_RE = /\/(?:auth|system|admin)\/(?:users?|roles?|menus?|permissions?|depts?|logs?|clients?|dicts?)\b/i;

  const LOGIN_ACTION_RE =
    /(login|log\s*in|sign\s*in|signin|sign\s*up|signup|register|create.?account|登\s*录|登\s*陆|注\s*册|创建账号|创建账户)/i;
  const SEARCH_CONTEXT_RE =
    /(search|query|keyword|filter|搜索|查询|筛选|过滤|重置|列表|创建时间|用户管理|部门|状态|新增|新建|添加|编辑|删除|导出|导入|批量|操作)/i;
  const NON_USER_SECRET_PW_RE =
    /(api[\s_.-]?key|secret[\s_.-]?key|access[\s_.-]?key|app[\s_.-]?secret|client[\s_.-]?secret|private[\s_.-]?key|webhook|access[\s_.-]?token|refresh[\s_.-]?token|bot[\s_.-]?token|smtp|redis|mysql|postgres|pgsql|mongo|jdbc|datasource|db[\s_.-]?pass|oss|minio|s3[\s_.-]?secret|cos[\s_.-]?secret|qiniu|ftp|sftp|ssh|proxy[\s_.-]?pass|keystore|cert[\s_.-]?pass|pay[\s_.-]?key|merchant[\s_.-]?key|接口密钥|访问密钥|应用密钥|私钥|令牌|数据库密码|连接密码|服务密码|代理密码|加密密钥|签名密钥|证书密码|支付密钥|商户密钥)/i;

  const FEDERATED_ACTION_RE =
    /(sign\s*in|log\s*in|login|continue\s+with|connect|authorize|oauth|sso|登\s*录|登\s*陆|通过.*继续|使用.*继续|第三方登录|快捷登录)/i;
  const FEDERATED_PROVIDERS = [
    ['Google', /\bgoogle\b|谷歌/i],
    ['GitHub', /\bgithub\b/i],
    ['Microsoft', /\bmicrosoft\b|微软|office\s*365|azure/i],
    ['Apple', /\bapple\b|苹果/i],
    ['GitLab', /\bgitlab\b/i],
    ['Slack', /\bslack\b/i],
    ['Discord', /\bdiscord\b/i],
    ['Facebook', /\bfacebook\b|脸书/i],
    ['Twitter', /\btwitter\b|推特/i],
    ['WeChat', /\bwechat\b|微信/i],
    ['DingTalk', /\bdingtalk\b|钉钉/i],
    ['Feishu', /\bfeishu\b|\blark\b|飞书/i],
    ['QQ', /\bqq\b/i],
    ['Solana', /\bsolana\b/i],
  ];

  const fieldText = (el) =>
    [
      el.name,
      el.id,
      el.autocomplete,
      el.inputMode,
      el.placeholder,
      el.getAttribute?.('aria-label') || '',
      el.getAttribute?.('title') || '',
      el.getAttribute?.('role') || '',
    ]
      .join(' ')
      .toLowerCase();

  const fieldContextText = (el) => {
    const parts = [fieldText(el)];
    let cur = el;
    for (let i = 0; i < 4 && cur; i++) {
      cur = cur.parentElement;
      if (!cur) break;
      parts.push((cur.textContent || '').slice(0, 360));
      if (/^(form|main|section|article|aside)$/i.test(cur.tagName)) break;
    }
    return parts.join(' ').toLowerCase();
  };

  const logicalFormScope = (anchor) => {
    if (!anchor) return document;
    if (anchor.form) return anchor.form;
    const dialog = anchor.closest?.(
      '[role="dialog"], dialog, .modal, .el-dialog, .ant-modal, .arco-modal, .layui-layer',
    );
    let cur = anchor.parentElement;
    let best = null;
    for (let i = 0; i < 8 && cur && cur !== document.body && cur !== document.documentElement; i++) {
      const inputs = Array.from(
        cur.querySelectorAll('input:not([type="hidden"]), select, textarea'),
      ).filter(visible);
      if (inputs.length > 9) break;
      const hasAction = Boolean(
        cur.querySelector('button, input[type="submit"], input[type="button"], [role="button"], a'),
      );
      if (inputs.length >= 2 || (inputs.length >= 1 && hasAction)) {
        best = cur;
        if (/login|signin|sign-in|auth|form|card|box|panel/i.test(`${cur.className} ${cur.id}`)) {
          break;
        }
      }
      if (cur === dialog) break;
      cur = cur.parentElement;
    }
    return best || dialog || document;
  };

  const pageLoginContext = () => {
    const pathAndHash = `${location.pathname || ''} ${location.hash || ''}`;
    if (ADMIN_AUTH_PATH_RE.test(pathAndHash)) return false;
    const rawTitle = document.title || '';
    const safeTitle = CERT_FALSE_POSITIVE_RE.test(rawTitle) ? '' : rawTitle;
    const segs = (location.pathname || '').split('/').filter(Boolean);
    const hashSegs = (location.hash || '').split(/[/?]/).filter(Boolean);
    return LOGIN_PAGE_RE.test(
      `${safeTitle} ${location.hostname || ''} ${segs[segs.length - 1] || ''} ${hashSegs[hashSegs.length - 1] || ''}`,
    );
  };

  const looksLikeSearchFilter = (el) => {
    const text = fieldContextText(el);
    if (LOGIN_PAGE_RE.test(text) || LOGIN_ACTION_RE.test(text) || pageLoginContext()) return false;
    if (el.type === 'search') return true;
    return SEARCH_CONTEXT_RE.test(text);
  };

  const usernameFields = () =>
    queryAllDeep(
      document,
      'input[type="text"], input[type="email"], input[type="tel"], input[type="search"], input[type="number"], input[inputmode="numeric"], input:not([type])',
    ).filter((el) => {
      if (el.type === 'password' || knownPasswordInputs.has(el) || !visible(el)) return false;
      const text = fieldText(el);
      if (/(search|query|keyword|验证码|验证|code|otp|totp)/i.test(text)) return false;
      if (looksLikeSearchFilter(el)) return false;
      return (
        el.type === 'email' ||
        el.autocomplete === 'username' ||
        el.autocomplete === 'email' ||
        /(user|username|email|account|login|phone|mobile|apple.?id|staff|emp|uid|member|账号|账户|邮箱|邮件|手机|电话|用户名|工号|学号|员工号)/i.test(
          text,
        )
      );
    });

  const actionText = (el) => {
    const parts = [
      el.textContent || '',
      el.getAttribute?.('aria-label') || '',
      el.getAttribute?.('title') || '',
      el.getAttribute?.('href') || '',
      el.value || '',
    ];
    if (el.querySelectorAll) {
      for (const media of el.querySelectorAll('img[alt], img[title], svg title, [aria-label]')) {
        if (media.tagName.toLowerCase() === 'title') parts.push(media.textContent || '');
        else {
          parts.push(
            media.getAttribute('alt') || '',
            media.getAttribute('title') || '',
            media.getAttribute('aria-label') || '',
          );
        }
      }
    }
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  };

  const federatedProviderFromText = (text) => {
    const normalized = String(text || '');
    for (const [name, re] of FEDERATED_PROVIDERS) {
      if (re.test(normalized)) return name;
    }
    return '';
  };

  const federatedLoginAction = (target) => {
    const el = target?.closest?.('button, a, [role="button"], input[type="button"], input[type="submit"]');
    if (!el || !visible(el)) return null;
    const ownVisibleText = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (ownVisibleText.length > 48) return null;
    if (/(联系|客服|分享|帮助|文档|协议|了解更多|绑定|关联|解绑|share|contact|support|help|docs)/i.test(ownVisibleText)) {
      return null;
    }
    const text = actionText(el);
    const provider = federatedProviderFromText(text);
    if (!provider || !FEDERATED_ACTION_RE.test(text)) return null;
    return { el, provider };
  };

  const providerAccountName = (provider) => (provider ? `${provider} 登录` : '第三方登录');

  const readRememberedUsername = (maxAgeMs = USERNAME_TTL_MS) => {
    try {
      const raw = sessionStorage.getItem(USERNAME_CACHE_KEY);
      if (!raw) return '';
      const saved = JSON.parse(raw);
      const age = Date.now() - Number(saved.ts || 0);
      if (saved?.origin !== location.origin || age > USERNAME_TTL_MS) {
        sessionStorage.removeItem(USERNAME_CACHE_KEY);
        return '';
      }
      if (age > maxAgeMs) return '';
      return typeof saved.value === 'string' ? saved.value : '';
    } catch {
      return '';
    }
  };

  const rememberUsername = (value) => {
    const trimmed = String(value || '').trim();
    if (!trimmed) return;
    try {
      sessionStorage.setItem(
        USERNAME_CACHE_KEY,
        JSON.stringify({ origin: location.origin, value: trimmed, ts: Date.now() }),
      );
    } catch {
      /* ignore */
    }
  };

  const rememberVisibleUsername = () => {
    const fields = usernameFields().filter((el) => el.value && visible(el));
    const active = fields.find((el) => el === document.activeElement);
    const picked = active || fields[0];
    if (picked) rememberUsername(picked.value);
  };

  const TENANT_RE =
    /(tenant|租户|企业|公司|单位|机构|组织|部门|团队|工作区|商户|院校|学校|域名|域账号|登录域|domain|realm|company|corp\b|enterprise|institution|organization|organisation|department|dept\b|workspace|merchant|unit\b|team\b|school|agency|\borg)/i;
  const TENANT_NAME_RE =
    /((tenant|company|enterprise|organization|organisation|institution|department|dept|workspace|merchant|unit|team|school|agency|domain|realm|org)[\s_.:-]*(name|label)|租户名称|企业名称|公司名称|单位名称|机构名称|组织名称|部门名称|商户名称)/i;
  const LANG_CONTROL_RE =
    /(?:^|[\s_.:-])(?:lang|locale|language|i18n|theme|timezone)(?:$|[\s_.:-])|语言|简体|繁體|english|日本語/i;
  const CUSTOM_SELECT_ROOT =
    '.ant-select, .el-select, .el-cascader, .n-select, .n-cascader, .n-base-selection, .ivu-select, .arco-select, .semi-select, .t-select, .p-select, .p-dropdown, .v-select, .q-select, .select2-container, .react-select__control, [data-slot="select-trigger"]';
  const CUSTOM_SELECT_QUERY = `${CUSTOM_SELECT_ROOT}, [role="combobox"], [aria-haspopup="listbox"]`;
  const cleanTenantText = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  const isTenantPlaceholder = (value) =>
    /^(请选择|请选)(\s|$|租户|企业|公司|单位|机构|组织|部门|团队|工作区|商户)|^(选择|select|choose|please\s+select)(\s|$)/i.test(
      cleanTenantText(value),
    );

  const tenantFieldText = (el) => {
    const parts = [
      fieldText(el),
      el.getAttribute?.('data-field') || '',
      el.getAttribute?.('data-name') || '',
      el.getAttribute?.('data-testid') || '',
      typeof el.className === 'string' ? el.className : '',
      el.closest?.('label')?.textContent || '',
    ];
    for (const label of Array.from(el.labels || [])) parts.push(label.textContent || '');
    if (el.id) {
      const explicit = Array.from(document.querySelectorAll('label[for]')).find(
        (label) => label.htmlFor === el.id,
      );
      if (explicit) parts.push(explicit.textContent || '');
    }
    for (const id of (el.getAttribute?.('aria-labelledby') || '').split(/\s+/).filter(Boolean)) {
      parts.push(document.getElementById(id)?.textContent || '');
    }
    const item = el.closest?.(
      '.form-item, .form-group, .field, .ant-form-item, .el-form-item, .n-form-item, .ivu-form-item, .arco-form-item',
    );
    const itemLabel = item?.querySelector?.(
      'label, .ant-form-item-label, .el-form-item__label, .n-form-item-label, .ivu-form-item-label, .arco-form-item-label',
    );
    if (itemLabel) parts.push(itemLabel.textContent || '');
    return parts.join(' ').toLowerCase();
  };

  const isLangControl = (el) =>
    LANG_CONTROL_RE.test(`${tenantFieldText(el)} ${(el.textContent || '').slice(0, 60)}`);

  const isTenantField = (el) => !isLangControl(el) && TENANT_RE.test(tenantFieldText(el));

  const readTenantControl = (el) => {
    if (!el) return '';
    if (el.tagName === 'SELECT') {
      const option = el.selectedOptions?.[0];
      const optionText = cleanTenantText(option?.textContent);
      const value = cleanTenantText(el.value);
      const picked = TENANT_NAME_RE.test(tenantFieldText(el)) ? optionText || value : value || optionText;
      return isTenantPlaceholder(picked) ? '' : picked;
    }
    if ('value' in el && cleanTenantText(el.value)) {
      const value = cleanTenantText(el.value);
      return isTenantPlaceholder(value) ? '' : value;
    }
    for (const attr of ['aria-valuetext', 'data-label', 'data-value']) {
      const value = cleanTenantText(el.getAttribute?.(attr));
      if (value && !isTenantPlaceholder(value)) return value;
    }
    const selected = el.querySelector?.(
      '.ant-select-selection-item, .el-select__selected-item, .el-cascader__search-input + span, .n-base-selection-label, .ivu-select-selected-value, .arco-select-view-value, .semi-select-selection-text, .p-select-label, .p-dropdown-label, .v-select__selection-text, .q-field__native, .select2-selection__rendered, .react-select__single-value, [data-slot="select-value"], [aria-selected="true"]',
    );
    const selectedText = cleanTenantText(selected?.getAttribute?.('title') || selected?.textContent);
    if (selectedText && !isTenantPlaceholder(selectedText)) return selectedText;
    const inner = Array.from(el.querySelectorAll?.('input') || []).find((input) => cleanTenantText(input.value));
    const innerValue = cleanTenantText(inner?.value);
    if (innerValue && !isTenantPlaceholder(innerValue)) return innerValue;
    const text = cleanTenantText(el.textContent);
    return text && text.length <= 120 && !isTenantPlaceholder(text) ? text : '';
  };

  const customSelectControls = (scope) => {
    const seen = new Set();
    const out = [];
    for (const node of scope.querySelectorAll(CUSTOM_SELECT_QUERY)) {
      const root = node.closest?.(CUSTOM_SELECT_ROOT) || node;
      if (seen.has(root)) continue;
      seen.add(root);
      out.push(root);
    }
    return out;
  };

  const beforePassword = (el, pw) =>
    !!(el.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING);

  const NON_TENANT_FALLBACK_RE =
    /(lang|locale|language|i18n|country|region|area|phone|mobile|tel|dial|prefix|calling|currency|theme|timezone|语言|国家|地区|区号|时区|币种|主题|简体中文|繁體中文|中文|english|日本語|한국어)/i;
  const NON_TENANT_VALUE_RE =
    /^(\+?\d{1,4}|(zh|en|ja|ko|fr|de|es|ru|pt|it)([-_][a-z]{2,4})?|(中国|中国大陆|china|usa?|hong\s*kong|taiwan|japan|korea|singapore)\s*\+?\d{1,4}|简体中文|繁體中文|中文(\s*\(.*\))?|english(\s*\(.*\))?|日本語|한국어|français|deutsch|español)$/i;

  const tenantForPassword = (pw) => {
    const scope = logicalFormScope(pw);
    const scopes = scope === document ? [scope] : [scope, document];
    for (const current of scopes) {
      const input = Array.from(
        current.querySelectorAll(
          'input[type="text"], input[type="email"], input[type="tel"], input[type="number"], input[inputmode="numeric"], input:not([type])',
        ),
      ).find((el) => el !== pw && el.type !== 'password' && el.value && visible(el) && isTenantField(el));
      if (input) return readTenantControl(input);
      const select = Array.from(current.querySelectorAll('select')).find(
        (el) => visible(el) && isTenantField(el) && readTenantControl(el),
      );
      if (select) return readTenantControl(select);
      const custom = customSelectControls(current).find(
        (el) => visible(el) && isTenantField(el) && readTenantControl(el),
      );
      if (custom) return readTenantControl(custom);
      const hidden = Array.from(current.querySelectorAll('input[type="hidden"]')).find(
        (el) => el.value && isTenantField(el),
      );
      if (hidden) return readTenantControl(hidden);
      if (current !== scope) break;
    }

    // 有些站点的租户选择器没有 name/label，只能根据登录表单里唯一的已选下拉兜底；
    // 排除常见的语言切换与国家/手机区号下拉，避免把「+86 / 简体中文」误抓成租户触发重复保存。
    const dropdowns = [
      ...Array.from(scope.querySelectorAll('select')),
      ...customSelectControls(scope),
    ].filter((el, index, all) => {
      if (all.indexOf(el) !== index || !visible(el) || !beforePassword(el, pw) || isLangControl(el)) return false;
      const val = readTenantControl(el);
      if (!val) return false;
      const optLabel = el.tagName === 'SELECT' ? cleanTenantText(el.selectedOptions?.[0]?.textContent) : '';
      if (
        NON_TENANT_FALLBACK_RE.test(tenantFieldText(el)) ||
        NON_TENANT_VALUE_RE.test(val) ||
        (optLabel && NON_TENANT_VALUE_RE.test(optLabel))
      ) {
        return false;
      }
      return true;
    });
    return dropdowns.length === 1 ? readTenantControl(dropdowns[0]) : '';
  };

  const captureUsernameFields = (scope, pw) =>
    queryAllDeep(
      scope,
      'input[type="text"], input[type="email"], input[type="tel"], input[type="search"], input[type="number"], input[inputmode="numeric"], input:not([type])',
    ).filter((el) => {
      if (el === pw || el.type === 'password' || knownPasswordInputs.has(el) || !el.value || !visible(el)) {
        return false;
      }
      const text = fieldText(el);
      if (/(search|query|keyword|验证码|验证|code|otp|totp)/i.test(text)) return false;
      if (isTenantField(el)) return false;
      if (looksLikeSearchFilter(el)) return false;
      return true;
    });

  const usernameForPassword = (pw) => {
    const scope = logicalFormScope(pw);
    const fields = captureUsernameFields(scope, pw);
    const active = fields.find((el) => el === document.activeElement);
    if (active) return active.value;

    const likely = new Set(usernameFields());
    let username = '';
    let likelyUsername = '';
    for (const el of fields) {
      if (el.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING) {
        username = el.value;
        if (likely.has(el)) likelyUsername = el.value;
      }
    }
    if (!username && fields[0]) username = fields[0].value;
    return likelyUsername || username || readRememberedUsername(USERNAME_CAPTURE_CACHE_MS);
  };

  const OTP_STRONG_RE =
    /(otp|totp|\bmfa\b|\b2fa\b|one.?time|authenticator|动态码|动态口令|短信码|安全码|(verification|security|auth|sms|email)[\s_-]?code)/i;
  const OTP_WEAK_RE = /(code\b|token\b|verif|验证码|校验码|验证|口令)/i;
  const OTP_EXCLUDE_RE =
    /(invite|referr|promo|coupon|discount|gift|redeem|activation|serial|zip|postal|country|barcode|qrcode|org[_-]?code|dept[_-]?code|role[_-]?code|menu[_-]?code|dict[_-]?code|area[_-]?code|region[_-]?code|stock[_-]?code|credit[_-]?code|tax[_-]?code|邀请|推荐|优惠|折扣|兑换|激活|序列|卡密|区号|邮编|提取码|访问码|条码|二维码|图形验证|图片验证|算式|编码|编号|代码|统一社会信用)/i;
  const otpNumericish = (el) =>
    el.inputMode === 'numeric' ||
    el.type === 'tel' ||
    el.type === 'number' ||
    (Number(el.maxLength) > 0 && Number(el.maxLength) <= 8);

  const otpFields = () =>
    queryAllDeep(document, 'input:not([type="password"]):not([type="hidden"])').filter((el) => {
      if (!visible(el) || knownPasswordInputs.has(el)) return false;
      if (el.autocomplete === 'one-time-code') return true;
      const text = [
        el.name,
        el.id,
        el.autocomplete,
        el.inputMode,
        el.placeholder,
        el.getAttribute('aria-label') || '',
      ]
        .join(' ')
        .toLowerCase();
      if (OTP_EXCLUDE_RE.test(text)) return false;
      if (OTP_STRONG_RE.test(text)) return true;
      return OTP_WEAK_RE.test(text) && otpNumericish(el);
    });

  const passwordFieldText = (el) =>
    [
      el.name,
      el.id,
      el.autocomplete,
      el.placeholder,
      el.getAttribute('aria-label') || '',
      el.getAttribute('title') || '',
      el.closest('label')?.textContent || '',
      el.parentElement?.textContent || '',
    ]
      .join(' ')
      .toLowerCase();

  const CHANGE_PW_CONTEXT_RE =
    /(修改密码|更改密码|重置密码|设置密码|找回密码|忘记密码|新密码|change.?password|reset.?password|update.?password|set.?password|new.?password|forgot)/i;
  const NON_LOGIN_FORM_RE =
    /((新增|新建|添加|编辑|修改|邀请|创建|重置)\s*(用户|成员|员工|人员|管理员|子账号|客户)|(新增|新建|添加|编辑|修改|邀请)\s*(账号|账户)|用户管理|成员管理|账号管理|人员管理|系统设置|参数设置|参数配置|基础配置|邮件配置|邮件设置|存储配置|数据源配置|密钥管理|(add|create|new|edit|invite)\s+(a\s+)?(user|member|employee|admin)|user\s+management|system\s+settings)/i;

  const passwordFormScope = (el) =>
    (el.closest &&
      el.closest('[role="dialog"], dialog, .modal, .el-dialog, .ant-modal, .arco-modal, .layui-layer')) ||
    el.form ||
    (logicalFormScope(el) !== document ? logicalFormScope(el) : null);

  const scopeHasExplicitLoginAction = (scope) => {
    if (!scope || scope === document) return false;
    return Array.from(
      scope.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"], a'),
    ).some((btn) => visible(btn) && LOGIN_ACTION_RE.test(actionText(btn)));
  };

  const passwordLooksLoginRelated = (el) => {
    const pwText = passwordFieldText(el);
    if (NON_USER_SECRET_PW_RE.test(pwText)) return false;
    const ctx = fieldContextText(el);
    if (CHANGE_PW_CONTEXT_RE.test(ctx)) return true;
    const scope = passwordFormScope(el);
    if (scope) {
      if (NON_LOGIN_FORM_RE.test(`${ctx} ${(scope.textContent || '').slice(0, 600)}`)) return false;
      if (scope.querySelector('textarea')) return false;
      const controls = Array.from(scope.querySelectorAll('input, select')).filter(
        (c) => c.type !== 'hidden' && visible(c),
      );
      if (controls.length > 8) return false;
    } else if (NON_LOGIN_FORM_RE.test(ctx)) {
      return false;
    }
    if (isPageAuthenticated()) {
      return LOGIN_ACTION_RE.test(ctx) || scopeHasExplicitLoginAction(scope);
    }
    if (LOGIN_PAGE_RE.test(ctx) || LOGIN_ACTION_RE.test(ctx) || pageLoginContext()) return true;
    return true;
  };

  const pickPasswordField = () => {
    const fields = passwordFields().filter((el) => el.value && passwordLooksLoginRelated(el));
    if (!fields.length) return null;
    const negRe = /(confirm|confirmation|repeat|retype|again|确认|重复|再次|二次|校验)/i;
    const oldRe = /(old|current|原密码|旧密码|当前密码)/i;
    return (
      fields.find((el) => {
        const text = passwordFieldText(el);
        return !negRe.test(text) && !oldRe.test(text);
      }) || fields[0]
    );
  };

  const cleanCandidateText = (raw) => {
    let out = String(raw || '').trim();
    for (let i = 0; i < 2; i += 1) {
      try {
        const decoded = decodeURIComponent(out);
        if (decoded === out) break;
        out = decoded;
      } catch {
        break;
      }
    }
    return out.trim();
  };

  const TOTP_SETUP_CONTEXT_RE =
    /(totp|authenticator|two.?factor|2fa|mfa|setup.?key|otp.?secret|验证器|两步验证|二次验证|双重验证|动态口令|谷歌验证|无法扫描)/i;
  const TOTP_WEAK_CONTEXT_RE = /(secret|密钥|秘钥|手动输入)/i;
  const CAPTCHA_CONTEXT_RE =
    /(captcha|图形验证|图片验证|滑动验证|拼图|算式|请计算|计算结果|看不清|换一张|点击刷新)/i;
  const BASE32_SECRET_RE =
    /(?:[A-Z2-7]{4}[\s-]+){3,}[A-Z2-7]{4}=*|(?:[A-Z2-7]{8}[\s-]+)+[A-Z2-7]{8}=*|[A-Z2-7]{16,}=*/g;

  let totpPageHint = false;
  let totpPageHintAt = 0;
  const pageTotpSetupContext = () => {
    const now = Date.now();
    if (now - totpPageHintAt < 2000) return totpPageHint;
    totpPageHintAt = now;
    const sample = `${document.title || ''} ${(document.body?.textContent || '').slice(0, 30000)}`;
    totpPageHint = TOTP_SETUP_CONTEXT_RE.test(sample);
    return totpPageHint;
  };

  const extractOtpauth = (raw) => {
    const text = cleanCandidateText(raw);
    const match = text.match(/otpauth:\/\/[^\s"'<>\\]+/i);
    return match ? match[0].replace(/[),.;]+$/, '') : '';
  };

  const normalizeBase32Secret = (raw) => {
    const clean = cleanCandidateText(raw).replace(/[\s-]+/g, '').toUpperCase();
    return /^[A-Z2-7]+=*$/.test(clean) && clean.length >= 16 && /[2-7]/.test(clean)
      ? clean
      : '';
  };

  const extractBase32Secret = (raw) => {
    const text = cleanCandidateText(raw);
    if (/^(?:data|blob):/i.test(text) || text.length > 2048) return '';
    if (CAPTCHA_CONTEXT_RE.test(text)) return '';
    if (
      !TOTP_SETUP_CONTEXT_RE.test(text) &&
      !(TOTP_WEAK_CONTEXT_RE.test(text) && pageTotpSetupContext())
    ) {
      return '';
    }
    const matches = text.toUpperCase().match(BASE32_SECRET_RE) || [];
    for (const m of matches) {
      const clean = normalizeBase32Secret(m);
      if (clean) return clean;
    }
    return '';
  };

  const extractTotpSecret = () => {
    const attrNames = [
      'href',
      'src',
      'value',
      'data-url',
      'data-uri',
      'data-otpauth',
      'data-secret',
      'aria-label',
      'title',
      'alt',
    ];
    for (const el of Array.from(
      document.querySelectorAll(
        'a, img, canvas, svg, input, textarea, [data-secret], [data-otpauth], [data-url], [data-uri]',
      ),
    )) {
      if (!visible(el)) continue;
      for (const name of attrNames) {
        const value = name === 'value' ? el.value : el.getAttribute?.(name);
        const otpauth = extractOtpauth(value);
        if (otpauth) return otpauth;
        const base32 = extractBase32Secret(value);
        if (base32) return base32;
      }
    }
    for (const el of Array.from(
      document.querySelectorAll('label, p, span, div, code, pre, kbd, strong, li'),
    )) {
      if (!visible(el)) continue;
      const ownText = (el.textContent || '').replace(/\s+/g, ' ').trim();
      const parentText = (el.parentElement?.textContent || '').replace(/\s+/g, ' ').trim();
      const text = ownText.length <= 600 ? ownText : parentText.length <= 900 ? parentText : '';
      if (!text) continue;
      const otpauth = extractOtpauth(text);
      if (otpauth) return otpauth;
      const base32 = extractBase32Secret(text);
      if (base32) return base32;
    }
    return '';
  };

  const extractTotpSecretAsync = async () => {
    const direct = extractTotpSecret();
    if (direct) return direct;
    const Detector = window.BarcodeDetector;
    if (typeof Detector !== 'function') return '';
    let detector = null;
    try {
      detector = new Detector({ formats: ['qr_code'] });
    } catch {
      return '';
    }
    const nodes = Array.from(document.querySelectorAll('img, canvas, video')).filter(visible).slice(0, 8);
    for (const el of nodes) {
      try {
        if (el instanceof HTMLImageElement && !el.complete) continue;
        const codes = await detector.detect(el);
        for (const code of codes || []) {
          const raw = code.rawValue || '';
          const otpauth = extractOtpauth(raw);
          if (otpauth) return otpauth;
          const base32 = extractBase32Secret(raw);
          if (base32) return base32;
        }
      } catch {
        /* ignore */
      }
    }
    return '';
  };

  const hasSuccessHint = () =>
    Array.from(
      document.querySelectorAll('a, button, [role="button"], input[type="button"], input[type="submit"]'),
    )
      .slice(0, 220)
      .some((el) => {
        if (!visible(el)) return false;
        const text = [
          el.textContent || '',
          el.getAttribute('aria-label') || '',
          el.getAttribute('title') || '',
          el.getAttribute('href') || '',
          el.value || '',
        ]
          .join(' ')
          .toLowerCase();
        return /(logout|log\s*out|signout|sign\s*out|退出|注销|登出)/i.test(text);
      });

  const hasLoggedInShell = () => {
    if (pageLoginContext()) return false;
    const navs = Array.from(
      document.querySelectorAll(
        'aside, [role="navigation"], .ant-layout-sider, .el-aside, .n-layout-sider, .sidebar, .side-menu',
      ),
    ).filter(visible);
    for (const nav of navs) {
      const items = Array.from(
        nav.querySelectorAll('a, [role="menuitem"], .ant-menu-item, .el-menu-item, li'),
      ).filter(visible);
      if (items.length >= 4) return true;
    }
    const hasTable = Array.from(
      document.querySelectorAll('.ant-table, .el-table, .vxe-table, table'),
    ).some(visible);
    const hasPager = Array.from(
      document.querySelectorAll('.ant-pagination, .el-pagination, [class*="pagination"]'),
    ).some(visible);
    return hasTable && hasPager;
  };

  let authHint = false;
  let authHintAt = 0;
  const pageLoggedIn = () => {
    const now = Date.now();
    if (now - authHintAt < 2000) return authHint;
    authHintAt = now;
    authHint = hasSuccessHint();
    return authHint;
  };

  let shellHint = false;
  let shellHintAt = 0;
  const isPageAuthenticated = () => {
    if (pageLoggedIn()) return true;
    const now = Date.now();
    if (now - shellHintAt < 2000) return shellHint;
    shellHintAt = now;
    shellHint = hasLoggedInShell();
    return shellHint;
  };

  const LOGIN_ERROR_TEXT_RE =
    /(密码错误|账号或密码|用户名或密码|验证码错误|校验码错误|登录失败|认证失败|账号不存在|用户不存在|账户已锁定|账号已锁定|invalid\s+(?:username|password|credentials)|incorrect\s+(?:username|password)|login\s+failed|authentication\s+failed)/i;

  const hasLoginError = () =>
    Array.from(
      document.querySelectorAll(
        '[role="alert"], .el-message--error, .ant-message-error, .ant-notification-notice-error, .ant-form-item-explain-error, .el-form-item__error, .error, .err-msg, .toast',
      ),
    )
      .slice(0, 40)
      .some((el) => visible(el) && LOGIN_ERROR_TEXT_RE.test((el.textContent || '').slice(0, 240)));

  const successSignals = async () => {
    const pws = passwordFields();
    return {
      visiblePasswordFields: pws.length,
      filledPasswordFields: pws.filter((el) => el.value).length,
      visibleOtpFields: otpFields().length,
      successHint: hasSuccessHint(),
      hasLoginError: hasLoginError(),
      totp: await extractTotpSecretAsync(),
    };
  };

  const send = (msg, done) => {
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        void chrome.runtime.lastError;
        if (done) done(res);
      });
    } catch {
      /* ignore */
    }
  };

  const refreshLiveDraft = () => {
    rememberVisibleUsername();
    const pw = pickPasswordField();
    if (!pw || !pw.value) return null;
    const username = usernameForPassword(pw);
    if (username) rememberUsername(username);
    liveLoginDraft = {
      origin: location.origin,
      url: location.href,
      title: document.title || '',
      username,
      password: pw.value,
      tenant: tenantForPassword(pw) || undefined,
      at: Date.now(),
    };
    return liveLoginDraft;
  };

  const captureCandidate = async (useFallbackDraft = false) => {
    const draft =
      refreshLiveDraft() ||
      (useFallbackDraft && liveLoginDraft && Date.now() - liveLoginDraft.at < 60_000
        ? liveLoginDraft
        : null);
    if (!draft || !draft.password) return;

    const now = Date.now();
    const dedupKey = [draft.origin, draft.username || '', draft.password, draft.tenant || ''].join('\0');
    if (dedupKey === lastSentKey && now - lastSent < 1500) return;
    lastSent = now;
    lastSentKey = dedupKey;

    const candidate = {
      type: 'capture:candidate',
      origin: draft.origin,
      url: draft.url,
      title: draft.title,
      username: draft.username,
      password: draft.password,
      tenant: draft.tenant,
    };
    send(candidate);
    const totp = await extractTotpSecretAsync();
    if (totp) send({ ...candidate, totp });
  };

  const captureFederatedCandidate = async (provider) => {
    const authProvider = String(provider || '').trim();
    if (!authProvider) return;

    const now = Date.now();
    const dedupKey = `${location.origin}\0__fed__\0${authProvider}`;
    if (dedupKey === lastSentKey && now - lastSent < 1500) return;
    lastSent = now;
    lastSentKey = dedupKey;

    const candidate = {
      type: 'capture:candidate',
      origin: location.origin,
      url: location.href,
      title: document.title || '',
      username: providerAccountName(authProvider),
      password: '',
      authProvider,
    };
    send(candidate);
    const totp = await extractTotpSecretAsync();
    if (totp) send({ ...candidate, totp });
  };

  const checkSuccess = async () => {
    send({
      type: 'capture:successCheck',
      origin: location.origin,
      url: location.href,
      title: document.title || '',
      signals: await successSignals(),
    });
  };

  const scheduleSuccessCheck = () => {
    if (Date.now() > successCheckUntil) return;
    clearTimeout(successTimer);
    successTimer = setTimeout(() => void checkSuccess(), 250);
  };

  const armSuccessChecks = (windowMs = DEFAULT_CHECK_WINDOW_MS) => {
    successCheckUntil = Math.max(successCheckUntil, Date.now() + windowMs);
    for (const delay of CHECK_DELAYS) setTimeout(() => void checkSuccess(), delay);
  };

  const loginAction = (provider, useFallbackDraft = false) => {
    rememberVisibleUsername();
    armSuccessChecks(provider ? 120_000 : DEFAULT_CHECK_WINDOW_MS);
    if (provider) void captureFederatedCandidate(provider);
    else void captureCandidate(useFallbackDraft);
  };

  const NON_SUBMIT_CLICK_RE =
    /(^(?:×|✕|✖|取消|关闭|返回|重置|清空|cancel|close|back|reset|clear)$|忘记密码|找回密码|扫码登录|二维码登录|短信登录|验证码登录|获取验证码|发送验证码|重新发送|换一张|看不清|显示密码|隐藏密码|forgot\s*password|send\s*code|get\s*code|show\s*password|hide\s*password|toggle\s*password)/i;
  const CANCEL_CANDIDATE_CLICK_RE = /(^(?:×|✕|✖|取消|关闭|cancel|close)$|扫码登录|二维码登录)/i;

  const classifyClickTarget = (target) => {
    if (!target || !target.closest) return 'ignore';
    if (
      target.closest(
        '.ant-input-password-icon, .ant-input-clear-icon, .el-input__clear, .n-base-clear, [role="tab"], .el-tabs__item, .ant-tabs-tab',
      )
    ) {
      return 'ignore';
    }
    if (
      target.closest(
        '.modal-close, .el-dialog__headerbtn, .ant-modal-close, .arco-modal-close-btn, [aria-label="Close" i], [aria-label="关闭"]',
      )
    ) {
      return 'cancel';
    }
    const clickable = target.closest(
      'button, input[type="submit"], input[type="button"], a, [role="button"], [class*="login-btn"], [class*="btn-login"], [class*="submit-btn"], [class*="btn-submit"]',
    );
    if (!clickable) return 'ignore';
    const label = actionText(clickable);
    if (CANCEL_CANDIDATE_CLICK_RE.test(label)) return 'cancel';
    if (NON_SUBMIT_CLICK_RE.test(label)) return 'ignore';
    return 'submit';
  };

  const maybeReportOAuthNav = () => {
    try {
      if (window.top !== window) return;
    } catch {
      return;
    }
    const q = location.search || '';
    if (q.length < 12) return;
    const hasClientId = /[?&](client_id|appid|app_id)=/i.test(q);
    const hasRedirect = /[?&](redirect_uri|redirect_url|redirect_to|oauth_callback|return_url|return_to)=/i.test(q);
    const casLike =
      /[?&]service=https?(%3a%2f%2f|:\/\/)/i.test(q) && /\/login\/?$/i.test(location.pathname);
    const googleLike =
      /(^|\.)accounts\.google\.com$/i.test(location.hostname) && /[?&](origin|continue|client_id)=/i.test(q);
    if (!(hasClientId && hasRedirect) && !casLike && !googleLike) return;
    send({ type: 'capture:oauthNav', url: location.href });
  };

  try {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === 'capture:armSuccess') {
        armSuccessChecks(Math.min(Number(msg.windowMs) || 120_000, 300_000));
      }
    });
  } catch {
    /* ignore */
  }

  document.addEventListener(
    'input',
    () => {
      trackPasswordInputs();
      refreshLiveDraft();
    },
    true,
  );
  document.addEventListener(
    'change',
    () => {
      trackPasswordInputs();
      refreshLiveDraft();
    },
    true,
  );
  document.addEventListener('submit', () => loginAction(''), true);
  document.addEventListener(
    'click',
    (e) => {
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      const t = path[0] && path[0].nodeType === 1 ? path[0] : e.target;
      const federated = isPageAuthenticated() ? null : federatedLoginAction(t);
      if (federated) {
        loginAction(federated.provider);
        return;
      }
      const kind = classifyClickTarget(t);
      if (kind === 'cancel') {
        liveLoginDraft = null;
        send({ type: 'capture:cancelCandidate' });
        return;
      }
      if (kind === 'submit') loginAction('');
    },
    true,
  );
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Enter') loginAction('');
    },
    true,
  );

  // 滑块/图形点选验证码松手自动触发 AJAX 登录的场景（全程无 button click / submit 事件）
  const onPointerRelease = (e) => {
    if (!liveLoginDraft || Date.now() - liveLoginDraft.at > 90_000) return;
    const t = e.target;
    const meta = `${t?.className || ''} ${t?.id || ''} ${t?.parentElement?.className || ''}`;
    if (/(verify|slider|geetest|captcha|drag|swipe|move-block|nc_iconfont)/i.test(meta)) {
      loginAction('', true);
    }
  };
  document.addEventListener('pointerup', onPointerRelease, true);
  document.addEventListener('mouseup', onPointerRelease, true);
  document.addEventListener('touchend', onPointerRelease, true);

  const onRouteOrUnload = () => {
    if (liveLoginDraft && Date.now() - liveLoginDraft.at < 30_000) {
      void captureCandidate(true);
      armSuccessChecks(DEFAULT_CHECK_WINDOW_MS);
    }
  };
  window.addEventListener('beforeunload', onRouteOrUnload);
  window.addEventListener('pagehide', onRouteOrUnload);
  window.addEventListener('hashchange', () => {
    onRouteOrUnload();
    scheduleSuccessCheck();
  });
  window.addEventListener('popstate', () => {
    onRouteOrUnload();
    scheduleSuccessCheck();
  });

  new MutationObserver(() => {
    if (typeof location === 'undefined') return;
    if (location.href !== lastHref) {
      lastHref = location.href;
      onRouteOrUnload();
    }
    scheduleSuccessCheck();
  }).observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['type', 'style', 'class', 'hidden', 'autocomplete', 'inputmode'],
  });

  trackPasswordInputs();
  rememberVisibleUsername();
  armSuccessChecks(7000);
  maybeReportOAuthNav();
})();
