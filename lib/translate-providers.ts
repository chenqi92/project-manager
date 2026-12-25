// ---------------------------------------------------------------------------
// 沉浸式翻译多渠道引擎（运行于 background Service Worker，密钥不暴露给网页）
// 支持三大类共 20 种渠道：
// 1. 免费免配：Google 免费翻译、Microsoft Edge 免费翻译、MyMemory 免费翻译、DeepLX 自建/本地
// 2. 传统平台：百度翻译开放平台（内置 UTF-8 MD5 签名）、有道智云 v3（SHA-256 签名）、DeepL 官方、小牛翻译
// 3. AI 服务商：OpenAI、Claude (Anthropic)、Google Gemini、DeepSeek、阿里云通义千问 Qwen、
//    智谱 GLM、月之暗面 Kimi、火山方舟豆包、硅基流动 SiliconFlow、OpenRouter、Groq、xAI Grok、
//    Ollama 本地大模型、自定义 OpenAI 兼容 (New API / OneAPI)
// ---------------------------------------------------------------------------

export type TranslateDisplayMode = 'bilingual' | 'replace';
export type TranslateBilingualStyle = 'plain' | 'quote' | 'tint' | 'blur';
export type TranslateInputTrigger = 'triple-space' | 'alt-t' | 'both' | 'off';

export type TranslateProviderCategory = 'free' | 'ai' | 'api';

export type TranslateProviderId =
  // 免费 / 自建免 Key
  | 'google-free'
  | 'microsoft-free'
  | 'mymemory-free'
  | 'deeplx'
  // 传统翻译开放平台
  | 'baidu'
  | 'youdao'
  | 'deepl'
  | 'niutrans'
  // AI 大模型服务商
  | 'openai'
  | 'anthropic'
  | 'gemini'
  | 'deepseek'
  | 'qwen'
  | 'zhipu'
  | 'kimi'
  | 'doubao'
  | 'siliconflow'
  | 'openrouter'
  | 'groq'
  | 'xai'
  | 'ollama'
  | 'custom-openai';

export interface TranslateProviderCredential {
  apiKey?: string;
  /** 百度 appid / 有道 appKey */
  appId?: string;
  /** 自定义或覆盖接口地址 */
  apiBase?: string;
  /** AI 模型名称或火山方舟 Endpoint ID */
  model?: string;
  /** 可选自定义系统提示词 */
  systemPrompt?: string;
}

export interface TranslateSettings {
  /** 是否全局启用沉浸式翻译脚本（需全站权限；未开启时仍可通过 Popup / 右键单页触发） */
  enabled?: boolean;
  /** 当前激活渠道，默认 google-free */
  provider?: TranslateProviderId;
  /** 网页翻译展示模式：bilingual 原文下方双语对照 | replace 直接替换原文 */
  displayMode?: TranslateDisplayMode;
  /** 双语对照视觉样式 */
  bilingualStyle?: TranslateBilingualStyle;
  /** 网页翻译目标语言（默认 zh-CN） */
  targetLang?: string;
  /** 输入框互译：母语（默认 zh-CN） */
  nativeLang?: string;
  /** 输入框互译：对方语言（默认 en） */
  foreignLang?: string;
  /** 输入框快捷替换触发方式（默认 both：连按 3 次空格 或 Alt+T） */
  inputTrigger?: TranslateInputTrigger;
  /** 是否在页面右侧边缘显示轻量翻译胶囊（默认 true） */
  floatingBall?: boolean;
  /** 是否开启划词快捷翻译小图标（默认 false，避免阅读干扰，可按需开启） */
  selectionTranslate?: boolean;
  /** 金库锁定时若当前渠道需解密密钥，是否自动回退到免费 Google 翻译（默认 true） */
  fallbackFreeWhenLocked?: boolean;
  /** 不显示右侧翻译胶囊的域名 origin 列表 */
  mutedOrigins?: string[];
  /** 各渠道独立保存的凭据与模型配置（切换渠道不丢失原配置，随金库加密同步） */
  providers?: Partial<Record<TranslateProviderId, TranslateProviderCredential>>;
}

/** 同步到 storage.local 供网页脚本读取的非机密偏好（严禁包含任何 apiKey / appId） */
export interface TranslatePublicPrefs {
  enabled: boolean;
  provider: TranslateProviderId;
  providerLabel: string;
  providerIsFree: boolean;
  displayMode: TranslateDisplayMode;
  bilingualStyle: TranslateBilingualStyle;
  targetLang: string;
  nativeLang: string;
  foreignLang: string;
  inputTrigger: TranslateInputTrigger;
  floatingBall: boolean;
  selectionTranslate: boolean;
  fallbackFreeWhenLocked: boolean;
  mutedOrigins: string[];
}

export interface TranslateProviderMeta {
  id: TranslateProviderId;
  name: string;
  shortName: string;
  category: TranslateProviderCategory;
  needsKey: boolean;
  needsAppId?: boolean;
  defaultBase?: string;
  defaultModel?: string;
  models?: string[];
  protocol?: 'openai' | 'anthropic' | 'gemini' | 'native';
  keyPlaceholder?: string;
  appIdPlaceholder?: string;
  basePlaceholder?: string;
}

export const TRANSLATE_LANGUAGES: Array<{ code: string; label: string }> = [
  { code: 'zh-CN', label: '简体中文' },
  { code: 'zh-TW', label: '繁體中文' },
  { code: 'en', label: 'English' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
  { code: 'fr', label: 'Français' },
  { code: 'de', label: 'Deutsch' },
  { code: 'es', label: 'Español' },
  { code: 'ru', label: 'Русский' },
  { code: 'pt', label: 'Português' },
  { code: 'it', label: 'Italiano' },
  { code: 'vi', label: 'Tiếng Việt' },
  { code: 'th', label: 'ไทย' },
  { code: 'ar', label: 'العربية' },
];

export const TRANSLATE_PROVIDERS: TranslateProviderMeta[] = [
  // ---- 免费免配 ----
  {
    id: 'google-free',
    name: 'Google 翻译（免费）',
    shortName: 'Google',
    category: 'free',
    needsKey: false,
    protocol: 'native',
  },
  {
    id: 'microsoft-free',
    name: 'Microsoft Edge 翻译（免费）',
    shortName: 'Microsoft',
    category: 'free',
    needsKey: false,
    protocol: 'native',
  },
  {
    id: 'mymemory-free',
    name: 'MyMemory 翻译（免费）',
    shortName: 'MyMemory',
    category: 'free',
    needsKey: false,
    protocol: 'native',
  },
  {
    id: 'deeplx',
    name: 'DeepLX（本地 / 自建）',
    shortName: 'DeepLX',
    category: 'free',
    needsKey: false,
    defaultBase: 'http://127.0.0.1:1188/translate',
    basePlaceholder: 'http://127.0.0.1:1188/translate',
    keyPlaceholder: '访问令牌（无鉴权可留空）',
    protocol: 'native',
  },

  // ---- AI 大模型服务商 ----
  {
    id: 'deepseek',
    name: 'DeepSeek（深度求索）',
    shortName: 'DeepSeek',
    category: 'ai',
    needsKey: true,
    defaultBase: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    protocol: 'openai',
    keyPlaceholder: 'sk-...',
  },
  {
    id: 'openai',
    name: 'OpenAI',
    shortName: 'OpenAI',
    category: 'ai',
    needsKey: true,
    defaultBase: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    models: ['gpt-4o-mini', 'gpt-4.1-mini', 'gpt-4.1-nano', 'gpt-4o'],
    protocol: 'openai',
    keyPlaceholder: 'sk-...',
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    shortName: 'Gemini',
    category: 'ai',
    needsKey: true,
    defaultBase: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-flash',
    models: ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro', 'gemini-2.0-flash'],
    protocol: 'gemini',
    keyPlaceholder: 'AIza...',
  },
  {
    id: 'anthropic',
    name: 'Claude (Anthropic)',
    shortName: 'Claude',
    category: 'ai',
    needsKey: true,
    defaultBase: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-3-5-haiku-latest',
    models: ['claude-3-5-haiku-latest', 'claude-3-7-sonnet-latest', 'claude-sonnet-4-20250514'],
    protocol: 'anthropic',
    keyPlaceholder: 'sk-ant-...',
  },
  {
    id: 'qwen',
    name: '阿里云百炼（通义千问）',
    shortName: '通义千问',
    category: 'ai',
    needsKey: true,
    defaultBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    models: ['qwen-mt-turbo', 'qwen-mt-plus', 'qwen-plus', 'qwen-turbo'],
    protocol: 'openai',
    keyPlaceholder: 'sk-...',
  },
  {
    id: 'zhipu',
    name: '智谱清言（GLM）',
    shortName: '智谱 GLM',
    category: 'ai',
    needsKey: true,
    defaultBase: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-flash',
    models: ['glm-4-flash', 'glm-4-air', 'glm-4-plus'],
    protocol: 'openai',
    keyPlaceholder: '智谱 API Key',
  },
  {
    id: 'kimi',
    name: '月之暗面（Kimi / Moonshot）',
    shortName: 'Kimi',
    category: 'ai',
    needsKey: true,
    defaultBase: 'https://api.moonshot.cn/v1',
    defaultModel: 'moonshot-v1-8k',
    models: ['moonshot-v1-8k', 'kimi-k2-0711-preview', 'moonshot-v1-32k'],
    protocol: 'openai',
    keyPlaceholder: 'sk-...',
  },
  {
    id: 'doubao',
    name: '火山方舟（豆包 Doubao）',
    shortName: '豆包',
    category: 'ai',
    needsKey: true,
    defaultBase: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: 'doubao-1-5-lite-32k-250115',
    models: ['doubao-1-5-lite-32k-250115', 'doubao-1-5-pro-32k-250115'],
    protocol: 'openai',
    keyPlaceholder: '火山方舟 API Key',
  },
  {
    id: 'siliconflow',
    name: '硅基流动（SiliconFlow）',
    shortName: 'SiliconFlow',
    category: 'ai',
    needsKey: true,
    defaultBase: 'https://api.siliconflow.cn/v1',
    defaultModel: 'Qwen/Qwen2.5-7B-Instruct',
    models: [
      'Qwen/Qwen2.5-7B-Instruct',
      'Qwen/Qwen2.5-32B-Instruct',
      'deepseek-ai/DeepSeek-V3',
      'THUDM/glm-4-9b-chat',
    ],
    protocol: 'openai',
    keyPlaceholder: 'sk-...',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    shortName: 'OpenRouter',
    category: 'ai',
    needsKey: true,
    defaultBase: 'https://openrouter.ai/api/v1',
    defaultModel: 'google/gemini-2.5-flash',
    models: [
      'google/gemini-2.5-flash',
      'openai/gpt-4o-mini',
      'anthropic/claude-3.5-haiku',
      'deepseek/deepseek-chat',
    ],
    protocol: 'openai',
    keyPlaceholder: 'sk-or-...',
  },
  {
    id: 'groq',
    name: 'Groq',
    shortName: 'Groq',
    category: 'ai',
    needsKey: true,
    defaultBase: 'https://api.groq.com/openai/v1',
    defaultModel: 'llama-3.3-70b-versatile',
    models: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'gemma2-9b-it'],
    protocol: 'openai',
    keyPlaceholder: 'gsk_...',
  },
  {
    id: 'xai',
    name: 'xAI (Grok)',
    shortName: 'Grok',
    category: 'ai',
    needsKey: true,
    defaultBase: 'https://api.x.ai/v1',
    defaultModel: 'grok-3-mini',
    models: ['grok-3-mini', 'grok-3-fast'],
    protocol: 'openai',
    keyPlaceholder: 'xai-...',
  },
  {
    id: 'ollama',
    name: 'Ollama（本地模型）',
    shortName: 'Ollama',
    category: 'ai',
    needsKey: false,
    defaultBase: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5:7b',
    models: ['qwen2.5:7b', 'qwen2.5:14b', 'llama3.1:8b', 'gemma2:9b'],
    protocol: 'openai',
    keyPlaceholder: '本地默认免填',
  },
  {
    id: 'custom-openai',
    name: '自定义 OpenAI 兼容（New API / OneAPI）',
    shortName: '自定义 AI',
    category: 'ai',
    needsKey: true,
    defaultBase: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    models: ['gpt-4o-mini', 'deepseek-chat', 'claude-3-5-haiku-latest', 'gemini-2.5-flash'],
    protocol: 'openai',
    basePlaceholder: 'https://your-new-api.example.com/v1',
    keyPlaceholder: 'sk-...',
  },

  // ---- 传统翻译开放平台 ----
  {
    id: 'baidu',
    name: '百度翻译开放平台',
    shortName: '百度翻译',
    category: 'api',
    needsKey: true,
    needsAppId: true,
    defaultBase: 'https://fanyi-api.baidu.com/api/trans/vip/translate',
    appIdPlaceholder: '百度翻译 APP ID',
    keyPlaceholder: '百度翻译 密钥',
    protocol: 'native',
  },
  {
    id: 'youdao',
    name: '有道智云文本翻译',
    shortName: '有道翻译',
    category: 'api',
    needsKey: true,
    needsAppId: true,
    defaultBase: 'https://openapi.youdao.com/api',
    appIdPlaceholder: '有道应用 ID (appKey)',
    keyPlaceholder: '有道应用密钥 (appSecret)',
    protocol: 'native',
  },
  {
    id: 'deepl',
    name: 'DeepL 官方 API',
    shortName: 'DeepL',
    category: 'api',
    needsKey: true,
    keyPlaceholder: 'DeepL Auth Key（Free 以 :fx 结尾）',
    protocol: 'native',
  },
  {
    id: 'niutrans',
    name: '小牛翻译（NiuTrans）',
    shortName: '小牛翻译',
    category: 'api',
    needsKey: true,
    defaultBase: 'https://api.niutrans.com/NiuTransServer/translation',
    keyPlaceholder: '小牛翻译 API-KEY',
    protocol: 'native',
  },
];

export function getProviderMeta(id?: TranslateProviderId): TranslateProviderMeta {
  return TRANSLATE_PROVIDERS.find((p) => p.id === id) ?? TRANSLATE_PROVIDERS[0]!;
}

export function normalizeTranslateSettings(raw?: TranslateSettings): Required<
  Omit<TranslateSettings, 'providers'>
> & {
  providers: Partial<Record<TranslateProviderId, TranslateProviderCredential>>;
} {
  return {
    enabled: raw?.enabled === true,
    provider: raw?.provider ?? 'google-free',
    displayMode: raw?.displayMode ?? 'bilingual',
    bilingualStyle: raw?.bilingualStyle ?? 'quote',
    targetLang: raw?.targetLang ?? 'zh-CN',
    nativeLang: raw?.nativeLang ?? 'zh-CN',
    foreignLang: raw?.foreignLang ?? 'en',
    inputTrigger: raw?.inputTrigger ?? 'both',
    floatingBall: raw?.floatingBall !== false,
    selectionTranslate: raw?.selectionTranslate === true,
    fallbackFreeWhenLocked: raw?.fallbackFreeWhenLocked !== false,
    mutedOrigins: raw?.mutedOrigins ?? [],
    providers: raw?.providers ?? {},
  };
}

export function toTranslatePublicPrefs(raw?: TranslateSettings): TranslatePublicPrefs {
  const s = normalizeTranslateSettings(raw);
  const meta = getProviderMeta(s.provider);
  return {
    enabled: s.enabled,
    provider: s.provider,
    providerLabel: meta.shortName,
    providerIsFree: !meta.needsKey,
    displayMode: s.displayMode,
    bilingualStyle: s.bilingualStyle,
    targetLang: s.targetLang,
    nativeLang: s.nativeLang,
    foreignLang: s.foreignLang,
    inputTrigger: s.inputTrigger,
    floatingBall: s.floatingBall,
    selectionTranslate: s.selectionTranslate,
    fallbackFreeWhenLocked: s.fallbackFreeWhenLocked,
    mutedOrigins: s.mutedOrigins,
  };
}

// ============================ 语种智能识别与输入框方向解析 ============================

const INLINE_LANG_ALIASES: Record<string, string> = {
  zh: 'zh-CN',
  cn: 'zh-CN',
  'zh-cn': 'zh-CN',
  tw: 'zh-TW',
  hk: 'zh-TW',
  'zh-tw': 'zh-TW',
  en: 'en',
  ja: 'ja',
  jp: 'ja',
  ko: 'ko',
  kr: 'ko',
  fr: 'fr',
  de: 'de',
  es: 'es',
  ru: 'ru',
  pt: 'pt',
  it: 'it',
  vi: 'vi',
  th: 'th',
  ar: 'ar',
};

/** 粗粒度检测一段文本的主导语种，用于跳过同语种网页段落 & 输入框自动反向互译 */
export function detectTextLang(text: string): string {
  const clean = text
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[`*_~#<>{}[\]()0-9\s.,!?;:'"+\-=/\\|@$%^&]+/g, '');
  if (!clean) return 'unknown';
  let cjk = 0;
  let kana = 0;
  let hangul = 0;
  let cyrillic = 0;
  let arabic = 0;
  let thai = 0;
  let latin = 0;
  for (const ch of clean) {
    const cp = ch.codePointAt(0)!;
    if ((cp >= 0x3040 && cp <= 0x30ff) || (cp >= 0x31f0 && cp <= 0x31ff)) kana++;
    else if ((cp >= 0xac00 && cp <= 0xd7af) || (cp >= 0x1100 && cp <= 0x11ff)) hangul++;
    else if ((cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3400 && cp <= 0x4dbf)) cjk++;
    else if (cp >= 0x0400 && cp <= 0x04ff) cyrillic++;
    else if (cp >= 0x0600 && cp <= 0x06ff) arabic++;
    else if (cp >= 0x0e00 && cp <= 0x0e7f) thai++;
    else if ((cp >= 0x0041 && cp <= 0x007a) || (cp >= 0x00c0 && cp <= 0x024f)) latin++;
  }
  const total = clean.length;
  if (kana > 0 && (kana + cjk) / total > 0.2) return 'ja';
  if (hangul / total > 0.2) return 'ko';
  if (cjk / total > 0.22) return 'zh-CN';
  if (cyrillic / total > 0.3) return 'ru';
  if (arabic / total > 0.3) return 'ar';
  if (thai / total > 0.3) return 'th';
  if (latin / total > 0.4) return 'en';
  return 'unknown';
}

export function isSameLanguageFamily(a: string, b: string): boolean {
  if (!a || !b || a === 'unknown' || b === 'unknown') return false;
  if (a.toLowerCase() === b.toLowerCase()) return true;
  // zh-CN 与 zh-TW 不同，需要允许简繁互转
  return false;
}

/**
 * 解析输入框文本应翻译为哪种对方语言：
 * 1. 支持在文本末尾写 ` //ja`、` //en`、` //zh` 等显式指令并自动剥离该后缀；
 * 2. 未写指令时：若当前文本属于母语（如中文），自动译为设定的对方外语（如英文）；反之译回母语。
 */
export function resolveInputTranslationPlan(
  rawText: string,
  nativeLang = 'zh-CN',
  foreignLang = 'en',
): { cleanText: string; targetLang: string } {
  const trimmedRight = rawText.replace(/\s+$/, '');
  const directiveMatch = trimmedRight.match(/^(.*?)\s+\/\/([a-zA-Z]{2}(?:-[a-zA-Z]{2})?)$/);
  if (directiveMatch) {
    const alias = INLINE_LANG_ALIASES[directiveMatch[2]!.toLowerCase()];
    if (alias && directiveMatch[1]!.trim()) {
      return { cleanText: directiveMatch[1]!.trim(), targetLang: alias };
    }
  }
  const detected = detectTextLang(trimmedRight);
  const isNative =
    isSameLanguageFamily(detected, nativeLang) ||
    (nativeLang.startsWith('zh') && detected.startsWith('zh'));
  const targetLang = isNative ? foreignLang : nativeLang;
  return { cleanText: trimmedRight, targetLang };
}

// ============================ 内存 LRU 缓存 + Microsoft 免费 Token 缓存 ============================

const translationCache = new Map<string, string>();
const MAX_CACHE_ENTRIES = 2400;

function getCached(key: string): string | undefined {
  const hit = translationCache.get(key);
  if (hit !== undefined) {
    translationCache.delete(key);
    translationCache.set(key, hit);
  }
  return hit;
}

function setCached(key: string, val: string): void {
  if (!val) return;
  if (translationCache.has(key)) translationCache.delete(key);
  else if (translationCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = translationCache.keys().next().value;
    if (oldest !== undefined) translationCache.delete(oldest);
  }
  translationCache.set(key, val);
}

export function clearTranslateCache(): void {
  translationCache.clear();
}

let msEdgeAuthCache: { token: string; expiresAt: number } | null = null;

// ============================ 主调度入口 ============================

export interface ExecuteTranslateOptions {
  texts: string[];
  sourceLang?: string;
  targetLang?: string;
  /** 可选覆盖渠道（例如测试按钮直接测某个未保存渠道） */
  overrideProvider?: TranslateProviderId;
  overrideCredential?: TranslateProviderCredential;
  /** 金库当前是否处于锁定态（无解密后的密钥可用） */
  vaultLocked?: boolean;
  /** 注入自定义 fetch 便于单元测试 */
  fetchImpl?: typeof fetch;
}

export async function translateTexts(
  opts: ExecuteTranslateOptions,
  rawSettings?: TranslateSettings,
): Promise<{ translations: string[]; provider: TranslateProviderId }> {
  const settings = normalizeTranslateSettings(rawSettings);
  const doFetch = opts.fetchImpl ?? fetch;
  const targetLang = opts.targetLang || settings.targetLang || 'zh-CN';
  const sourceLang = opts.sourceLang || 'auto';

  let providerId = opts.overrideProvider ?? settings.provider;
  let meta = getProviderMeta(providerId);

  if (opts.vaultLocked && meta.needsKey && !opts.overrideCredential?.apiKey) {
    if (settings.fallbackFreeWhenLocked) {
      providerId = 'google-free';
      meta = getProviderMeta(providerId);
    } else {
      throw new Error('密码库已锁定，请先解锁后再使用需密钥的 AI / API 翻译渠道');
    }
  }

  const cred: TranslateProviderCredential = {
    ...(settings.providers[providerId] ?? {}),
    ...(opts.overrideCredential ?? {}),
  };

  const results = new Array<string>(opts.texts.length).fill('');
  const pendingIndices: number[] = [];
  const pendingTexts: string[] = [];

  const modelKey = cred.model || meta.defaultModel || '';
  for (let i = 0; i < opts.texts.length; i++) {
    const raw = opts.texts[i] ?? '';
    const trimmed = raw.trim();
    if (!trimmed) {
      results[i] = raw;
      continue;
    }
    const cacheKey = `${providerId}|${modelKey}|${sourceLang}|${targetLang}|${trimmed}`;
    const hit = getCached(cacheKey);
    if (hit !== undefined) {
      results[i] = hit;
    } else {
      pendingIndices.push(i);
      pendingTexts.push(trimmed);
    }
  }

  if (pendingTexts.length === 0) {
    return { translations: results, provider: providerId };
  }

  const translated = await dispatchProviderBatch({
    providerId,
    meta,
    cred,
    texts: pendingTexts,
    sourceLang,
    targetLang,
    doFetch,
  });

  for (let k = 0; k < pendingIndices.length; k++) {
    const idx = pendingIndices[k]!;
    const out = (translated[k] ?? pendingTexts[k] ?? '').trim();
    results[idx] = out;
    const cacheKey = `${providerId}|${modelKey}|${sourceLang}|${targetLang}|${pendingTexts[k]}`;
    if (out) setCached(cacheKey, out);
  }

  return { translations: results, provider: providerId };
}

// ============================ 各渠道协议适配实现 ============================

async function dispatchProviderBatch(args: {
  providerId: TranslateProviderId;
  meta: TranslateProviderMeta;
  cred: TranslateProviderCredential;
  texts: string[];
  sourceLang: string;
  targetLang: string;
  doFetch: typeof fetch;
}): Promise<string[]> {
  const { providerId, meta, cred, texts, sourceLang, targetLang, doFetch } = args;

  switch (providerId) {
    case 'google-free':
      return translateViaGoogleFree(texts, sourceLang, targetLang, doFetch);
    case 'microsoft-free':
      return translateViaMicrosoftFree(texts, sourceLang, targetLang, doFetch);
    case 'mymemory-free':
      return translateViaMyMemory(texts, sourceLang, targetLang, doFetch);
    case 'deeplx':
      return translateViaDeepLX(texts, sourceLang, targetLang, cred, doFetch);
    case 'baidu':
      return translateViaBaidu(texts, sourceLang, targetLang, cred, doFetch);
    case 'youdao':
      return translateViaYoudao(texts, sourceLang, targetLang, cred, doFetch);
    case 'deepl':
      return translateViaDeepL(texts, sourceLang, targetLang, cred, doFetch);
    case 'niutrans':
      return translateViaNiuTrans(texts, sourceLang, targetLang, cred, doFetch);
    default:
      if (meta.protocol === 'anthropic') {
        return translateViaAnthropic(texts, targetLang, meta, cred, doFetch);
      }
      if (meta.protocol === 'gemini') {
        return translateViaGemini(texts, targetLang, meta, cred, doFetch);
      }
      return translateViaOpenAiCompatible(texts, targetLang, meta, cred, doFetch);
  }
}

// -------------------- 1. Google 免费翻译 --------------------
async function translateViaGoogleFree(
  texts: string[],
  sourceLang: string,
  targetLang: string,
  doFetch: typeof fetch,
): Promise<string[]> {
  const sl = sourceLang === 'auto' ? 'auto' : toGoogleLang(sourceLang);
  const tl = toGoogleLang(targetLang);

  // 多段用特殊换行分隔符一次请求，若段数被吞则自动降级逐段请求
  const SEP = '\n\u2063\n';
  if (texts.length > 1 && texts.join(SEP).length <= 3600) {
    try {
      const joined = texts.join(SEP);
      const single = await fetchGoogleSingle(joined, sl, tl, doFetch);
      const parts = single.split(/\n?\u2063\n?/);
      if (parts.length === texts.length) {
        return parts.map((p) => p.trim());
      }
    } catch {
      // 降级为逐条并发
    }
  }
  return Promise.all(texts.map((t) => fetchGoogleSingle(t, sl, tl, doFetch)));
}

async function fetchGoogleSingle(
  text: string,
  sl: string,
  tl: string,
  doFetch: typeof fetch,
): Promise<string> {
  const url =
    `https://translate.googleapis.com/translate_a/single?client=gtx` +
    `&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&dt=t&q=${encodeURIComponent(text)}`;
  const r = await doFetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`Google 翻译请求失败 (HTTP ${r.status})`);
  const data = (await r.json()) as unknown;
  if (!Array.isArray(data) || !Array.isArray(data[0])) {
    throw new Error('Google 翻译返回格式异常');
  }
  return (data[0] as unknown[])
    .map((seg) => (Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : ''))
    .join('');
}

function toGoogleLang(code: string): string {
  const lower = code.toLowerCase();
  if (lower === 'zh-cn' || lower === 'zh') return 'zh-CN';
  if (lower === 'zh-tw' || lower === 'zh-hk') return 'zh-TW';
  return code;
}

// -------------------- 2. Microsoft Edge 免费翻译 --------------------
async function translateViaMicrosoftFree(
  texts: string[],
  sourceLang: string,
  targetLang: string,
  doFetch: typeof fetch,
): Promise<string[]> {
  const now = Date.now();
  if (!msEdgeAuthCache || msEdgeAuthCache.expiresAt <= now) {
    const authResp = await doFetch('https://edge.microsoft.com/translate/auth', {
      signal: AbortSignal.timeout(10_000),
    });
    if (!authResp.ok) throw new Error(`Microsoft 翻译鉴权失败 (HTTP ${authResp.status})`);
    const token = (await authResp.text()).trim();
    if (!token) throw new Error('Microsoft 翻译未返回有效令牌');
    msEdgeAuthCache = { token, expiresAt: now + 7 * 60_000 };
  }

  const to = toMicrosoftLang(targetLang);
  const fromParam =
    sourceLang && sourceLang !== 'auto' ? `&from=${encodeURIComponent(toMicrosoftLang(sourceLang))}` : '';
  const url = `https://api-edge.cognitive.microsofttranslator.com/translate?api-version=3.0&to=${encodeURIComponent(to)}${fromParam}`;

  const r = await doFetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${msEdgeAuthCache.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(texts.map((t) => ({ Text: t }))),
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) {
    msEdgeAuthCache = null;
    throw new Error(`Microsoft 翻译请求失败 (HTTP ${r.status})`);
  }
  const arr = (await r.json()) as Array<{ translations?: Array<{ text?: string }> }>;
  return texts.map((orig, i) => arr[i]?.translations?.[0]?.text ?? orig);
}

function toMicrosoftLang(code: string): string {
  const lower = code.toLowerCase();
  if (lower === 'zh-cn' || lower === 'zh') return 'zh-Hans';
  if (lower === 'zh-tw' || lower === 'zh-hk') return 'zh-Hant';
  return code;
}

// -------------------- 3. MyMemory 免费翻译 --------------------
async function translateViaMyMemory(
  texts: string[],
  sourceLang: string,
  targetLang: string,
  doFetch: typeof fetch,
): Promise<string[]> {
  return Promise.all(
    texts.map(async (text) => {
      const detected = sourceLang === 'auto' ? detectTextLang(text) : sourceLang;
      const from = detected === 'unknown' ? 'en' : detected;
      if (isSameLanguageFamily(from, targetLang)) return text;
      const pair = `${from}|${targetLang}`;
      const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(pair)}`;
      const r = await doFetch(url, { signal: AbortSignal.timeout(15_000) });
      if (!r.ok) throw new Error(`MyMemory 请求失败 (HTTP ${r.status})`);
      const j = (await r.json()) as { responseData?: { translatedText?: string } };
      return j.responseData?.translatedText || text;
    }),
  );
}

// -------------------- 4. DeepLX 自建/本地 --------------------
async function translateViaDeepLX(
  texts: string[],
  sourceLang: string,
  targetLang: string,
  cred: TranslateProviderCredential,
  doFetch: typeof fetch,
): Promise<string[]> {
  const endpoint = (cred.apiBase || 'http://127.0.0.1:1188/translate').trim();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cred.apiKey?.trim()) headers.Authorization = `Bearer ${cred.apiKey.trim()}`;
  const tl = toDeepLLang(targetLang);
  const sl = sourceLang === 'auto' ? 'auto' : toDeepLLang(sourceLang);
  return Promise.all(
    texts.map(async (text) => {
      const r = await doFetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text, source_lang: sl, target_lang: tl }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!r.ok) throw new Error(`DeepLX 请求失败 (HTTP ${r.status})`);
      const j = (await r.json()) as { data?: string };
      if (!j.data) throw new Error('DeepLX 未返回译文');
      return j.data;
    }),
  );
}

// -------------------- 5. 百度翻译开放平台（内置纯 TS UTF-8 MD5） --------------------
const BAIDU_LANG_MAP: Record<string, string> = {
  auto: 'auto',
  'zh-cn': 'zh',
  zh: 'zh',
  'zh-tw': 'cht',
  en: 'en',
  ja: 'jp',
  ko: 'kor',
  fr: 'fra',
  es: 'spa',
  de: 'de',
  ru: 'ru',
  pt: 'pt',
  it: 'it',
  vi: 'vie',
  th: 'th',
  ar: 'ara',
};

async function translateViaBaidu(
  texts: string[],
  sourceLang: string,
  targetLang: string,
  cred: TranslateProviderCredential,
  doFetch: typeof fetch,
): Promise<string[]> {
  const appid = cred.appId?.trim();
  const secret = cred.apiKey?.trim();
  if (!appid || !secret) throw new Error('请先配置百度翻译 APP ID 与密钥');
  const endpoint = (cred.apiBase || 'https://fanyi-api.baidu.com/api/trans/vip/translate').trim();
  const from = BAIDU_LANG_MAP[sourceLang.toLowerCase()] ?? 'auto';
  const to = BAIDU_LANG_MAP[targetLang.toLowerCase()] ?? 'zh';

  // 百度 API 原生按 \n 分段返回 trans_result 数组；先把段内自身换行替换为安全占位再还原
  const sanitized = texts.map((t) => t.replace(/\r?\n/g, ' '));
  const q = sanitized.join('\n');
  const salt = String(Date.now());
  const sign = md5Hex(`${appid}${q}${salt}${secret}`);

  const body = new URLSearchParams({ appid, q, from, to, salt, sign });
  const r = await doFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`百度翻译请求失败 (HTTP ${r.status})`);
  const j = (await r.json()) as {
    error_code?: string;
    error_msg?: string;
    trans_result?: Array<{ src: string; dst: string }>;
  };
  if (j.error_code) {
    throw new Error(`百度翻译错误 (${j.error_code}): ${j.error_msg || '请检查 APP ID / 密钥 / 余额'}`);
  }
  const list = j.trans_result ?? [];
  if (list.length === texts.length) {
    return list.map((item) => item.dst);
  }
  if (texts.length === 1) {
    return [list.map((item) => item.dst).join('\n')];
  }
  // 段数不一致时逐条兜底
  const out: string[] = [];
  for (const single of sanitized) {
    const s2 = String(Date.now()) + Math.floor(Math.random() * 1000);
    const sg = md5Hex(`${appid}${single}${s2}${secret}`);
    const rr = await doFetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ appid, q: single, from, to, salt: s2, sign: sg }).toString(),
      signal: AbortSignal.timeout(15_000),
    });
    const jj = (await rr.json()) as { trans_result?: Array<{ dst: string }> };
    out.push((jj.trans_result ?? []).map((x) => x.dst).join(' ') || single);
  }
  return out;
}

// -------------------- 6. 有道智云文本翻译 v3（SHA-256 签名） --------------------
async function translateViaYoudao(
  texts: string[],
  sourceLang: string,
  targetLang: string,
  cred: TranslateProviderCredential,
  doFetch: typeof fetch,
): Promise<string[]> {
  const appKey = cred.appId?.trim();
  const appSecret = cred.apiKey?.trim();
  if (!appKey || !appSecret) throw new Error('请先配置有道智云应用 ID (appKey) 与应用密钥');
  const endpoint = (cred.apiBase || 'https://openapi.youdao.com/api').trim();
  const to = targetLang.toLowerCase() === 'zh-cn' ? 'zh-CHS' : targetLang.toLowerCase() === 'zh-tw' ? 'zh-CHT' : targetLang;
  const from = sourceLang === 'auto' ? 'auto' : sourceLang;

  return Promise.all(
    texts.map(async (q) => {
      const salt = crypto.randomUUID();
      const curtime = String(Math.floor(Date.now() / 1000));
      const chars = [...q];
      const input =
        chars.length <= 20
          ? q
          : `${chars.slice(0, 10).join('')}${chars.length}${chars.slice(-10).join('')}`;
      const sign = await sha256Hex(`${appKey}${input}${salt}${curtime}${appSecret}`);
      const params = new URLSearchParams({
        q,
        from,
        to,
        appKey,
        salt,
        sign,
        signType: 'v3',
        curtime,
      });
      const r = await doFetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
        signal: AbortSignal.timeout(15_000),
      });
      if (!r.ok) throw new Error(`有道翻译请求失败 (HTTP ${r.status})`);
      const j = (await r.json()) as { errorCode?: string; translation?: string[] };
      if (j.errorCode && j.errorCode !== '0') {
        throw new Error(`有道翻译错误码: ${j.errorCode}`);
      }
      return j.translation?.join('\n') || q;
    }),
  );
}

// -------------------- 7. DeepL 官方 API --------------------
async function translateViaDeepL(
  texts: string[],
  sourceLang: string,
  targetLang: string,
  cred: TranslateProviderCredential,
  doFetch: typeof fetch,
): Promise<string[]> {
  const key = cred.apiKey?.trim();
  if (!key) throw new Error('请先配置 DeepL API Auth Key');
  const defaultHost = key.endsWith(':fx')
    ? 'https://api-free.deepl.com/v2/translate'
    : 'https://api.deepl.com/v2/translate';
  const endpoint = (cred.apiBase || defaultHost).trim();
  const payload: Record<string, unknown> = {
    text: texts,
    target_lang: toDeepLLang(targetLang),
  };
  if (sourceLang && sourceLang !== 'auto') {
    payload.source_lang = toDeepLLang(sourceLang).split('-')[0];
  }
  const r = await doFetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `DeepL-Auth-Key ${key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) throw new Error(`DeepL 请求失败 (HTTP ${r.status})`);
  const j = (await r.json()) as { translations?: Array<{ text: string }> };
  return texts.map((orig, i) => j.translations?.[i]?.text ?? orig);
}

function toDeepLLang(code: string): string {
  const lower = code.toLowerCase();
  if (lower === 'zh-cn' || lower === 'zh') return 'ZH-HANS';
  if (lower === 'zh-tw' || lower === 'zh-hk') return 'ZH-HANT';
  if (lower === 'en') return 'EN';
  return code.toUpperCase();
}

// -------------------- 8. 小牛翻译 (NiuTrans) --------------------
async function translateViaNiuTrans(
  texts: string[],
  sourceLang: string,
  targetLang: string,
  cred: TranslateProviderCredential,
  doFetch: typeof fetch,
): Promise<string[]> {
  const apikey = cred.apiKey?.trim();
  if (!apikey) throw new Error('请先配置小牛翻译 API-KEY');
  const endpoint = (cred.apiBase || 'https://api.niutrans.com/NiuTransServer/translation').trim();
  const to = targetLang.toLowerCase() === 'zh-cn' ? 'zh' : targetLang.toLowerCase() === 'zh-tw' ? 'cht' : targetLang;
  const from = sourceLang === 'auto' ? 'auto' : sourceLang;

  return Promise.all(
    texts.map(async (src_text) => {
      const r = await doFetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to, apikey, src_text }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!r.ok) throw new Error(`小牛翻译请求失败 (HTTP ${r.status})`);
      const j = (await r.json()) as { tgt_text?: string; error_msg?: string };
      if (!j.tgt_text && j.error_msg) throw new Error(`小牛翻译错误: ${j.error_msg}`);
      return j.tgt_text ?? src_text;
    }),
  );
}

// -------------------- 9. AI 大模型通用提示词与 JSON 索引对齐解析 --------------------

function langNameForPrompt(code: string): string {
  const hit = TRANSLATE_LANGUAGES.find((l) => l.code.toLowerCase() === code.toLowerCase());
  return hit ? `${hit.label} (${hit.code})` : code;
}

function buildAiTranslatePrompts(
  texts: string[],
  targetLang: string,
  customSystemPrompt?: string,
): { system: string; user: string; singleMode: boolean } {
  const langDesc = langNameForPrompt(targetLang);
  if (texts.length === 1) {
    const baseSys =
      customSystemPrompt?.trim() ||
      `You are a professional, accurate translator. Translate the user's text into ${langDesc}. Preserve technical terms, code identifiers, URLs, and tone naturally. Output ONLY the translated text without quotes, explanations, or markdown wrappers.`;
    return { system: baseSys, user: texts[0]!, singleMode: true };
  }

  const baseSys =
    customSystemPrompt?.trim() ||
    `You are a professional web translator. Translate every item in the input JSON array into ${langDesc}. Keep technical terms, variable names, brand names, and inline numbers accurate and natural. Return ONLY a valid JSON array of strings with the EXACT same length and order as the input array (e.g. ["译文1","译文2"]). Do not merge or skip items, and do not wrap in extra commentary.`;
  return {
    system: baseSys,
    user: JSON.stringify(texts),
    singleMode: false,
  };
}

function parseAiBatchOutput(rawOutput: string, expectedTexts: string[], singleMode: boolean): string[] {
  const cleaned = rawOutput.trim();
  if (singleMode) {
    return [cleaned.replace(/^```(?:json|text)?\s*/i, '').replace(/\s*```$/, '').trim()];
  }

  // 提取 JSON 数组（兼容模型包裹 ```json ... ``` 代码块）
  const stripped = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const tryParse = (candidate: string): string[] | null => {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (Array.isArray(parsed) && parsed.length === expectedTexts.length) {
        return parsed.map((item, idx) => {
          if (typeof item === 'string') return item;
          if (item && typeof item === 'object' && 't' in item) return String((item as { t: unknown }).t);
          return expectedTexts[idx]!;
        });
      }
    } catch {
      // ignore
    }
    return null;
  };

  const direct = tryParse(stripped);
  if (direct) return direct;

  const firstBracket = stripped.indexOf('[');
  const lastBracket = stripped.lastIndexOf(']');
  if (firstBracket >= 0 && lastBracket > firstBracket) {
    const sub = tryParse(stripped.slice(firstBracket, lastBracket + 1));
    if (sub) return sub;
  }

  // 兜底：按非空行切分
  const lines = stripped
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === expectedTexts.length) return lines;
  return expectedTexts.map((orig, i) => lines[i] ?? orig);
}

// 9a. OpenAI 及 12 家兼容服务商（OpenAI / DeepSeek / 通义千问 / 智谱 / Kimi / 豆包 / SiliconFlow / OpenRouter / Groq / Grok / Ollama / New API）
async function translateViaOpenAiCompatible(
  texts: string[],
  targetLang: string,
  meta: TranslateProviderMeta,
  cred: TranslateProviderCredential,
  doFetch: typeof fetch,
): Promise<string[]> {
  const key = cred.apiKey?.trim();
  if (meta.needsKey && !key) {
    throw new Error(`请先在沉浸式翻译设置中配置 ${meta.name} 的 API Key`);
  }
  const rawBase = (cred.apiBase || meta.defaultBase || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
  const endpoint = /\/chat\/completions$/i.test(rawBase) ? rawBase : `${rawBase}/chat/completions`;
  const model = (cred.model || meta.defaultModel || 'gpt-4o-mini').trim();
  const { system, user, singleMode } = buildAiTranslatePrompts(texts, targetLang, cred.systemPrompt);

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (key) headers.Authorization = `Bearer ${key}`;

  const r = await doFetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      temperature: 0.2,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
    signal: AbortSignal.timeout(35_000),
  });
  if (!r.ok) {
    const errBody = await r.text().catch(() => '');
    throw new Error(`${meta.shortName} 请求失败 (HTTP ${r.status}): ${errBody.slice(0, 160)}`);
  }
  const j = (await r.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = j.choices?.[0]?.message?.content ?? '';
  if (!content.trim()) throw new Error(`${meta.shortName} 返回内容为空`);
  return parseAiBatchOutput(content, texts, singleMode);
}

// 9b. Anthropic Claude 原生协议
async function translateViaAnthropic(
  texts: string[],
  targetLang: string,
  meta: TranslateProviderMeta,
  cred: TranslateProviderCredential,
  doFetch: typeof fetch,
): Promise<string[]> {
  const key = cred.apiKey?.trim();
  if (!key) throw new Error('请先配置 Claude (Anthropic) API Key');
  const rawBase = (cred.apiBase || meta.defaultBase || 'https://api.anthropic.com/v1').trim().replace(/\/+$/, '');
  const endpoint = /\/messages$/i.test(rawBase) ? rawBase : `${rawBase}/messages`;
  const model = (cred.model || meta.defaultModel || 'claude-3-5-haiku-latest').trim();
  const { system, user, singleMode } = buildAiTranslatePrompts(texts, targetLang, cred.systemPrompt);

  const r = await doFetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': key,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      max_tokens: 4096,
      temperature: 0.2,
      system,
      messages: [{ role: 'user', content: user }],
    }),
    signal: AbortSignal.timeout(35_000),
  });
  if (!r.ok) {
    const errBody = await r.text().catch(() => '');
    throw new Error(`Claude 请求失败 (HTTP ${r.status}): ${errBody.slice(0, 160)}`);
  }
  const j = (await r.json()) as { content?: Array<{ type?: string; text?: string }> };
  const content = (j.content ?? []).map((c) => c.text ?? '').join('');
  if (!content.trim()) throw new Error('Claude 返回内容为空');
  return parseAiBatchOutput(content, texts, singleMode);
}

// 9c. Google Gemini 原生协议
async function translateViaGemini(
  texts: string[],
  targetLang: string,
  meta: TranslateProviderMeta,
  cred: TranslateProviderCredential,
  doFetch: typeof fetch,
): Promise<string[]> {
  const key = cred.apiKey?.trim();
  if (!key) throw new Error('请先配置 Google Gemini API Key');
  const rawBase = (cred.apiBase || meta.defaultBase || 'https://generativelanguage.googleapis.com/v1beta')
    .trim()
    .replace(/\/+$/, '');
  const model = (cred.model || meta.defaultModel || 'gemini-2.5-flash').trim();
  const endpoint = `${rawBase}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
  const { system, user, singleMode } = buildAiTranslatePrompts(texts, targetLang, cred.systemPrompt);

  const r = await doFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      generationConfig: { temperature: 0.2 },
    }),
    signal: AbortSignal.timeout(35_000),
  });
  if (!r.ok) {
    const errBody = await r.text().catch(() => '');
    throw new Error(`Gemini 请求失败 (HTTP ${r.status}): ${errBody.slice(0, 160)}`);
  }
  const j = (await r.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const content = (j.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('');
  if (!content.trim()) throw new Error('Gemini 返回内容为空');
  return parseAiBatchOutput(content, texts, singleMode);
}

// ============================ 零依赖加密哈希工具（百度 MD5 & 有道 SHA-256） ============================

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 标准 RFC 1321 UTF-8 MD5（用于百度翻译开放平台签名） */
export function md5Hex(input: string): string {
  const utf8 = new TextEncoder().encode(input);
  const bitLen = utf8.length * 8;
  const padLen = ((56 - ((utf8.length + 1) % 64)) + 64) % 64;
  const buf = new Uint8Array(utf8.length + 1 + padLen + 8);
  buf.set(utf8);
  buf[utf8.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(buf.length - 8, bitLen >>> 0, true);
  view.setUint32(buf.length - 4, Math.floor(bitLen / 0x100000000) >>> 0, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) {
    K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
  }

  const rotl = (x: number, n: number) => ((x << n) | (x >>> (32 - n))) >>> 0;

  for (let offset = 0; offset < buf.length; offset += 64) {
    const M = new Uint32Array(16);
    for (let j = 0; j < 16; j++) M[j] = view.getUint32(offset + j * 4, true);

    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;

    for (let i = 0; i < 64; i++) {
      let F = 0;
      let g = 0;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      F = (F + A + K[i]! + M[g]!) >>> 0;
      A = D;
      D = C;
      C = B;
      B = (B + rotl(F, S[i]!)) >>> 0;
    }

    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  const out = new Uint8Array(16);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, a0, true);
  outView.setUint32(4, b0, true);
  outView.setUint32(8, c0, true);
  outView.setUint32(12, d0, true);
  return [...out].map((b) => b.toString(16).padStart(2, '0')).join('');
}
