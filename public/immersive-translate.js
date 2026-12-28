// 沉浸式网页、划词、输入框与图片翻译内容脚本 (public/immersive-translate.js)
// 特性：
// 1. 网页双模式沉浸翻译：「原文下方双语对照 (bilingual)」与「直接替换原文 (replace)」无缝切换、一键无损还原，严格排除隐藏 tooltip/sr-only 与导航栏，防宿主 flex 破版
// 2. 全屏 2D 自由拖拽悬浮球/分段胶囊：位置持久化 + 视口夹紧防裁切，点击 × 立即隐藏，点击「原文」还原页面但不丢失悬浮球
// 3. 类 Google 两段式划词翻译：选中段落先弹轻量翻译小图标，点击展开独立译文浮卡（支持双向语种与目标语切换）
// 4. 输入框增强翻译：在任意 input / textarea / contenteditable 中连按 3 次空格（或按 Alt+T）直接把内容替换为对方语言（支持末尾 //en //ja //zh 指令）
// 5. 网页图片翻译：大图右上角悬浮「译图」按钮 + 右键「翻译此图片」，支持原图覆盖译文与双栏原文/译文对照
(() => {
  if (window.__PEM_IMMERSIVE_TRANSLATE__) {
    if (typeof window.__PEM_IMMERSIVE_TRANSLATE_REFRESH__ === 'function') {
      window.__PEM_IMMERSIVE_TRANSLATE_REFRESH__();
    }
    return;
  }
  // 跳过 JSON 响应树查看器接管的纯 JSON 页
  const ct = ((typeof document !== 'undefined' && document.contentType) || '').toLowerCase();
  if (/^(application|text)\/([a-z.+-]*\+)?json\b/.test(ct)) return;

  window.__PEM_IMMERSIVE_TRANSLATE__ = true;

  const DOCK_POS_STORAGE_KEY = 'translateDockPos';

  const DEFAULT_PREFS = {
    enabled: false,
    provider: 'google-free',
    providerLabel: 'Google',
    providerIsFree: true,
    displayMode: 'bilingual', // 'bilingual' | 'replace'
    bilingualStyle: 'quote', // 'plain' | 'quote' | 'tint' | 'blur'
    targetLang: 'zh-CN',
    nativeLang: 'zh-CN',
    foreignLang: 'en',
    inputTrigger: 'both', // 'triple-space' | 'alt-t' | 'both' | 'off'
    floatingBall: true,
    selectionTranslate: true,
    imageTranslate: true,
    fallbackFreeWhenLocked: true,
    mutedOrigins: [],
  };

  const TARGET_LANG_OPTIONS = [
    { code: 'zh-CN', label: '简体中文' },
    { code: 'zh-TW', label: '繁體中文' },
    { code: 'en', label: 'English' },
    { code: 'ja', label: '日本語' },
    { code: 'ko', label: '한국어' },
    { code: 'fr', label: 'Français' },
    { code: 'de', label: 'Deutsch' },
    { code: 'es', label: 'Español' },
    { code: 'ru', label: 'Русский' },
  ];

  let prefs = { ...DEFAULT_PREFS };
  let pageState = 'idle'; // 'idle' | 'active'
  let activeMode = 'bilingual'; // 'bilingual' | 'replace'
  let activeGeneration = 0;
  let pendingCount = 0;
  let doneCount = 0;
  let lastError = '';

  // 悬浮球会话态：
  // - dockActivated: 本页一旦触发过翻译或打开过胶囊即保持可见，点击「原文」绝不凭空消失
  // - dockHidden: 仅点击 × 隐藏按钮时置 true，无论当前是原文还是翻译态都立即隐藏
  let dockActivated = false;
  let dockHidden = false;
  let pillExpanded = false;
  // 悬浮球 2D 视口位置（null 表示使用右侧安全区默认位）
  let dockPos = null; // { left: number, top: number }
  let dockPosRatio = null; // { xRatio: number, yRatio: number }
  let suppressClickUntil = 0;

  // Shadow UI 状态
  let host = null;
  let shadowRoot = null;
  let selectionChip = null; // { x, y, text, anchorRect }
  let selectionCard = null; // { x, y, src, dst, targetLang, loading, err, copied }
  let inputBadge = null; // { top, left, text, tone }
  let inputBadgeTimer = 0;

  // 图片翻译状态
  let hoveredImg = null; // HTMLImageElement | null
  let hoverImgChip = null; // { left, top, img }
  let hoverImgHideTimer = 0;
  let imageModal = null; // { srcUrl, dataUrl, imgEl, viewMode: 'overlay'|'original'|'text', targetLang, loading, err, result, copied }

  // 段落状态存储：确保「双语 <-> 替换 <-> 原文」毫秒级无损切换，不丢失 DOM 事件绑定
  // state: { srcText, transText, origTextNodes, externalBadge, modeApplied, queuedGen, retries }
  const blockStore = new WeakMap();
  const trackedBlocks = new Set();

  let intersectionObs = null;
  let mutationObs = null;
  let batchQueue = [];
  let batchFlushTimer = 0;
  let activeWorkers = 0;
  const MAX_CONCURRENT_BATCHES = 2;
  const MAX_BATCH_ITEMS = 8;
  const MAX_BATCH_CHARS = 1800;

  const send = (msg) =>
    new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          const err = chrome.runtime.lastError;
          if (err) return reject(new Error(err.message));
          if (!res) return reject(new Error('后台无响应'));
          if (!res.ok) return reject(new Error(res.error || '翻译失败'));
          resolve(res.data);
        });
      } catch (e) {
        reject(e);
      }
    });

  const esc = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  // -------------------- 语种快速识别与双向目标语推导 --------------------
  const INLINE_LANG_ALIASES = {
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

  const detectLang = (text) => {
    const clean = String(text || '')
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
      const cp = ch.codePointAt(0);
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
    if (cjk / total > 0.25) return 'zh-CN';
    if (cyrillic / total > 0.3) return 'ru';
    if (arabic / total > 0.3) return 'ar';
    if (thai / total > 0.3) return 'th';
    if (latin / total > 0.4) return 'en';
    return 'unknown';
  };

  const resolveInputPlan = (rawText) => {
    const trimmedRight = String(rawText || '').replace(/\s+$/, '');
    const m = trimmedRight.match(/^(.*?)\s+\/\/([a-zA-Z]{2}(?:-[a-zA-Z]{2})?)$/);
    if (m) {
      const code = INLINE_LANG_ALIASES[m[2].toLowerCase()];
      if (code && m[1].trim()) {
        return { cleanText: m[1].trim(), targetLang: code };
      }
    }
    const detected = detectLang(trimmedRight);
    const native = prefs.nativeLang || 'zh-CN';
    const foreign = prefs.foreignLang || 'en';
    const isNative =
      detected.toLowerCase() === native.toLowerCase() ||
      (native.toLowerCase().startsWith('zh') && detected.toLowerCase().startsWith('zh'));
    return {
      cleanText: trimmedRight,
      targetLang: isNative ? foreign : native,
    };
  };

  const resolveSelectionTargetLang = (text) => {
    const detected = detectLang(text);
    const preferred = prefs.targetLang || 'zh-CN';
    const foreign = prefs.foreignLang || 'en';
    if (
      detected !== 'unknown' &&
      (detected.toLowerCase() === preferred.toLowerCase() ||
        (preferred.toLowerCase().startsWith('zh') && detected.toLowerCase().startsWith('zh')))
    ) {
      return foreign.toLowerCase() === preferred.toLowerCase() ? 'en' : foreign;
    }
    return preferred;
  };

  // -------------------- 页面双语样式表（仅注入一条轻量 style 负责双语块排版） --------------------
  const ensureDocStyle = () => {
    if (document.getElementById('pem-it-doc-style')) return;
    const st = document.createElement('style');
    st.id = 'pem-it-doc-style';
    st.textContent = `
      .pem-it-bilingual {
        display: block;
        margin-top: 5px;
        margin-bottom: 2px;
        font-size: 0.94em;
        line-height: 1.6;
        font-weight: normal;
        word-break: break-word;
        white-space: normal;
        box-sizing: border-box;
      }
      .pem-it-bilingual[data-style="quote"] {
        padding-left: 10px;
        border-left: 2.5px solid rgba(13, 148, 136, 0.58);
        opacity: 0.92;
      }
      .pem-it-bilingual[data-style="plain"] {
        opacity: 0.88;
      }
      .pem-it-bilingual[data-style="tint"] {
        padding: 6px 10px;
        border-radius: 7px;
        background: rgba(13, 148, 136, 0.08);
      }
      .pem-it-bilingual[data-style="blur"] {
        padding-left: 10px;
        border-left: 2px dashed rgba(13, 148, 136, 0.45);
        filter: blur(4.5px);
        transition: filter .18s ease;
        cursor: pointer;
      }
      .pem-it-bilingual[data-style="blur"]:hover {
        filter: none;
      }
    `;
    (document.head || document.documentElement).appendChild(st);
  };

  // -------------------- 段落发现、无障碍/隐藏节点过滤与防破版布局守卫 --------------------
  // 排除脚本、代码、表单控件、自定义 tooltip、无障碍隐藏元素、以及页面顶部导航栏/工具栏，防止污染宿主 UI
  const SKIP_ANCESTOR_SEL = [
    'script',
    'style',
    'noscript',
    'code',
    'pre',
    'kbd',
    'samp',
    'var',
    'svg',
    'math',
    'canvas',
    'textarea',
    'input',
    'select',
    'option',
    'button',
    '[role="button"]',
    '[contenteditable="true"]',
    '[translate="no"]',
    '.notranslate',
    'tool-tip',
    '[role="tooltip"]',
    '[popover]',
    '.sr-only',
    '.visually-hidden',
    '.screen-reader-only',
    '.a11y-hidden',
    '[aria-hidden="true"]',
    'nav',
    '[role="navigation"]',
    '[role="menubar"]',
    '[role="toolbar"]',
    '[role="menu"]',
    '[role="listbox"]',
    '[role="tablist"]',
    '.AppHeader',
    '.Header',
    '#pem-web-assist',
    '#pem-immersive-translate',
    '[data-pem-it-ignore="1"]',
    '[data-pem-it-trans="1"]',
  ].join(', ');

  const BLOCK_CANDIDATE_SEL =
    'p, h1, h2, h3, h4, h5, h6, li, blockquote, figcaption, dd, dt, td, th, summary, div, [data-pem-it-inline-seg="1"]';

  const MIXED_CONTAINER_SEL = 'li, blockquote, td, th, div, section, article';

  const CHILD_BLOCK_TAG_RE =
    /^(P|DIV|UL|OL|LI|TABLE|THEAD|TBODY|TR|TD|TH|SECTION|ARTICLE|MAIN|ASIDE|HEADER|FOOTER|NAV|FORM|PRE|BLOCKQUOTE|H[1-6]|FIGURE|DL|HR)$/i;

  const INLINE_FORMATTING_TAG_RE =
    /^(SPAN|A|STRONG|B|EM|I|U|S|DEL|INS|MARK|SMALL|SUB|SUP|ABBR|TIME|BDI|BDO|CITE|Q|FONT|BR|WBR|CODE|KBD|SAMP|LABEL)$/i;

  const PURE_TOKEN_RE = /^[\s#0-9.,:;()[\]{}\-+/•·|—–_~*]+$/;

  const isVisuallyHiddenNode = (el) => {
    if (!el || !el.isConnected) return true;
    if (el.hidden) return true;
    if (el.getAttribute?.('aria-hidden') === 'true') return true;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return true;
    if (cs.opacity !== '' && Number(cs.opacity) === 0) return true;
    if (cs.fontSize === '0px') return true;
    if (cs.clip === 'rect(0px, 0px, 0px, 0px)' || cs.clip === 'rect(0, 0, 0, 0)') return true;
    if (typeof cs.clipPath === 'string' && cs.clipPath.includes('inset(50%)')) return true;
    const isClippedTiny =
      (cs.overflow === 'hidden' || cs.overflow === 'clip' || cs.position === 'absolute') &&
      (() => {
        const r = el.getBoundingClientRect();
        return r.width <= 2 && r.height <= 2;
      })();
    return isClippedTiny;
  };

  const isVisibleElement = (el) => {
    if (!el || !el.isConnected) return false;
    if (isVisuallyHiddenNode(el)) return false;
    const r = el.getBoundingClientRect();
    return r.width > 4 && r.height > 4;
  };

  const hasHiddenAncestorBetween = (nodeEl, stopEl) => {
    let cur = nodeEl;
    while (cur && cur !== stopEl && cur !== document.body) {
      if (isVisuallyHiddenNode(cur)) return true;
      cur = cur.parentElement;
    }
    return false;
  };

  const isHorizontalFlexOrGrid = (el) => {
    const cs = getComputedStyle(el);
    const disp = cs.display || '';
    if (disp === 'grid' || disp === 'inline-grid') return true;
    if (disp === 'flex' || disp === 'inline-flex') {
      const dir = (cs.flexDirection || 'row').toLowerCase();
      return !dir.startsWith('column');
    }
    return false;
  };

  const hasChildBlock = (el) => {
    for (const ch of el.children) {
      if (ch.getAttribute?.('data-pem-it-trans') === '1') continue;
      if (CHILD_BLOCK_TAG_RE.test(ch.tagName)) return true;
    }
    return false;
  };

  const collectTextNodes = (rootEl) => {
    const out = [];
    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (parent.closest(SKIP_ANCESTOR_SEL)) return NodeFilter.FILTER_REJECT;
        if (hasHiddenAncestorBetween(parent, rootEl)) return NodeFilter.FILTER_REJECT;
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_SKIP;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let cur = walker.nextNode();
    while (cur) {
      out.push(cur);
      cur = walker.nextNode();
    }
    // 若同一块内既有可读文字节点又有独立的纯编号/计数器节点（如 "#726"、"28"），保留编号节点不参与拼接与覆写
    if (out.length > 1) {
      const meaningful = out.filter((n) => !PURE_TOKEN_RE.test(n.nodeValue || ''));
      if (meaningful.length > 0 && meaningful.length < out.length) {
        return meaningful;
      }
    }
    return out;
  };

  const isMeaningfulText = (text) => {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    if (s.length < 2) return false;
    if (/^https?:\/\/\S+$/i.test(s)) return false;
    const meaningful = s.match(/[\p{L}\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/gu);
    return Boolean(meaningful && meaningful.length >= 2);
  };

  const isTranslatableText = (text) => {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    if (s.length < 2 || s.length > 4500) return false;
    if (!isMeaningfulText(s)) return false;
    const lang = detectLang(s);
    const tl = (prefs.targetLang || 'zh-CN').toLowerCase();
    // 若段落已纯属目标语种（且不含明显需要翻译的外文短语），跳过不重复翻译
    if (lang !== 'unknown' && lang.toLowerCase() === tl) {
      // 若目标语是中文，但段落是「复现步骤 / Steps to reproduce」这类中英双语标题，允许放行翻译英文部分
      if (tl.startsWith('zh') && /[A-Za-z]{2,}(?:\s+[A-Za-z]{2,})+/.test(s)) {
        return true;
      }
      return false;
    }
    return true;
  };

  const extractBlockSource = (el) => {
    const existing = blockStore.get(el);
    if (existing && existing.srcText) return existing.srcText;
    const nodes = collectTextNodes(el);
    if (nodes.length === 0) return '';
    return nodes
      .map((n) => n.nodeValue)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
  };

  // 为「同时包含直接文本与子块级元素」的混合容器（如 <li>步骤说明<ul>...</ul></li>）提取裸文本片段，杜绝漏译
  const ensureMixedInlineSegments = (rootNode) => {
    if (!rootNode || !rootNode.querySelectorAll) return;
    const containers = Array.from(rootNode.querySelectorAll(MIXED_CONTAINER_SEL));
    for (const el of containers) {
      if (el.closest(SKIP_ANCESTOR_SEL)) continue;
      if (!isVisibleElement(el)) continue;
      if (!hasChildBlock(el)) continue;
      if (el.tagName === 'DIV' && isHorizontalFlexOrGrid(el)) continue;

      const nodes = Array.from(el.childNodes);
      let run = [];
      const flushRun = () => {
        if (run.length === 0) return;
        const text = run
          .map((n) => n.textContent || '')
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim();
        const hasRealTextNode = run.some((n) => n.nodeType === 3 && (n.nodeValue || '').trim().length >= 2);
        if (hasRealTextNode && isTranslatableText(text)) {
          const wrapper = document.createElement('span');
          wrapper.setAttribute('data-pem-it-inline-seg', '1');
          wrapper.style.display = 'inline';
          el.insertBefore(wrapper, run[0]);
          for (const n of run) wrapper.appendChild(n);
        }
        run = [];
      };

      for (const child of nodes) {
        if (child.nodeType === 3) {
          run.push(child);
        } else if (child.nodeType === 1) {
          const isBlock = CHILD_BLOCK_TAG_RE.test(child.tagName);
          const isAlready =
            child.getAttribute?.('data-pem-it-trans') === '1' ||
            child.getAttribute?.('data-pem-it-inline-seg') === '1';
          const isSkip = child.matches?.(SKIP_ANCESTOR_SEL);
          if (!isBlock && !isAlready && !isSkip && INLINE_FORMATTING_TAG_RE.test(child.tagName)) {
            run.push(child);
          } else {
            flushRun();
          }
        } else {
          flushRun();
        }
      }
      flushRun();
    }
  };

  const findEligibleBlocks = (rootNode = document.body) => {
    if (!rootNode || !rootNode.querySelectorAll) return [];
    ensureMixedInlineSegments(rootNode);
    const candidates = Array.from(rootNode.querySelectorAll(BLOCK_CANDIDATE_SEL));
    const list = [];
    for (const el of candidates) {
      if (el.closest(SKIP_ANCESTOR_SEL)) continue;
      if (!isVisibleElement(el)) continue;
      if (hasChildBlock(el)) continue;
      if (el.tagName === 'DIV') {
        // 水平 flex / grid 的 div 是布局容器，不作为整块段落注入，避免撑乱顶栏/工具栏/元数据行
        if (isHorizontalFlexOrGrid(el)) continue;
        // 仅含行内格式化子标签（如多个 span/a/strong/code）的 div 应放行，避免漏译正文段落
        const nonInlineChildren = Array.from(el.children).filter(
          (ch) =>
            ch.getAttribute?.('data-pem-it-trans') !== '1' &&
            !INLINE_FORMATTING_TAG_RE.test(ch.tagName) &&
            !isVisuallyHiddenNode(ch),
        );
        if (nonInlineChildren.length > 0) continue;
      }
      const src = extractBlockSource(el);
      if (!isTranslatableText(src)) continue;
      list.push(el);
    }
    return list;
  };

  // -------------------- 段落渲染：下方双语 vs 直接替换原文 vs 无损还原 --------------------
  const removeBilingualChild = (el, state) => {
    if (state?.externalBadge) {
      state.externalBadge.remove();
      state.externalBadge = null;
    }
    for (const ch of Array.from(el.querySelectorAll(':scope > [data-pem-it-trans="1"]'))) {
      ch.remove();
    }
    // 兼容挂载在内部文本包装子元素内的双语节点
    for (const ch of Array.from(el.querySelectorAll('[data-pem-it-trans="1"]'))) {
      if (ch.closest('[data-pem-it-inline-seg="1"]') && ch.closest('[data-pem-it-inline-seg="1"]') !== el) {
        continue;
      }
      ch.remove();
    }
  };

  const restoreReplacedTextNodes = (state) => {
    if (!state?.origTextNodes) return;
    for (const item of state.origTextNodes) {
      if (item.node && item.node.nodeValue !== item.value) {
        item.node.nodeValue = item.value;
      }
    }
    state.origTextNodes = null;
  };

  const findFlexSafeInnerHost = (el) => {
    const visibleTextChildren = Array.from(el.children).filter((ch) => {
      if (ch.getAttribute?.('data-pem-it-trans') === '1') return false;
      if (ch.matches?.(SKIP_ANCESTOR_SEL) || isVisuallyHiddenNode(ch)) return false;
      if (!INLINE_FORMATTING_TAG_RE.test(ch.tagName) && ch.tagName !== 'DIV') return false;
      if (isHorizontalFlexOrGrid(ch)) return false;
      const t = (ch.textContent || '').trim();
      return t.length >= 2 && !PURE_TOKEN_RE.test(t);
    });
    return visibleTextChildren.length === 1 ? visibleTextChildren[0] : null;
  };

  const applyBlockRender = (el) => {
    const state = blockStore.get(el);
    if (!state || !state.transText || !el.isConnected) return;

    if (pageState !== 'active') {
      removeBilingualChild(el, state);
      restoreReplacedTextNodes(state);
      state.modeApplied = 'none';
      return;
    }

    if (activeMode === 'bilingual') {
      restoreReplacedTextNodes(state);
      ensureDocStyle();

      let badge = state.externalBadge;
      if (!badge || !badge.isConnected) {
        badge = el.querySelector(':scope > [data-pem-it-trans="1"]');
      }

      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'pem-it-bilingual';
        badge.setAttribute('data-pem-it-trans', '1');

        if (isHorizontalFlexOrGrid(el)) {
          // 宿主元素本身是水平 flex/grid（如 GitHub h1 标题行）：优先挂进其唯一非 flex 文本子容器，
          // 否则在父容器为垂直流时挂在元素后面，绝不作为水平 flex 子项挤爆原行布局
          const innerHost = findFlexSafeInnerHost(el);
          if (innerHost) {
            innerHost.appendChild(badge);
            state.externalBadge = badge;
          } else if (
            el.parentElement &&
            !isHorizontalFlexOrGrid(el.parentElement) &&
            !/^(TR|THEAD|TBODY|TABLE)$/i.test(el.parentElement.tagName)
          ) {
            el.insertAdjacentElement('afterend', badge);
            state.externalBadge = badge;
          } else {
            el.appendChild(badge);
          }
        } else {
          el.appendChild(badge);
        }
      }

      badge.setAttribute('data-style', prefs.bilingualStyle || 'quote');
      badge.textContent = state.transText;
      state.modeApplied = 'bilingual';
      return;
    }

    // activeMode === 'replace'：直接用译文替换原文，保留原 Text 节点引用与隐藏/编号节点不受破坏
    removeBilingualChild(el, state);
    if (!state.origTextNodes) {
      const textNodes = collectTextNodes(el);
      if (textNodes.length === 0) return;
      state.origTextNodes = textNodes.map((n) => ({ node: n, value: n.nodeValue || '' }));
    }
    if (state.origTextNodes.length > 0) {
      const lead = state.origTextNodes[0].value.match(/^\s*/)?.[0] ?? '';
      const tail = state.origTextNodes.at(-1).value.match(/\s*$/)?.[0] ?? '';
      state.origTextNodes[0].node.nodeValue = `${lead}${state.transText}${tail}`;
      for (let i = 1; i < state.origTextNodes.length; i++) {
        state.origTextNodes[i].node.nodeValue = '';
      }
      state.modeApplied = 'replace';
    }
  };

  // -------------------- 视口懒加载与分批并发翻译队列（含自动拆批重试防漏译） --------------------
  const enqueueBlock = (el) => {
    if (pageState !== 'active' || !el?.isConnected) return;
    let state = blockStore.get(el);
    const srcText = extractBlockSource(el);
    if (!isTranslatableText(srcText)) return;
    if (!state) {
      state = {
        srcText,
        transText: '',
        origTextNodes: null,
        externalBadge: null,
        modeApplied: 'none',
        queuedGen: 0,
        retries: 0,
      };
      blockStore.set(el, state);
    }
    trackedBlocks.add(el);
    if (state.transText) {
      applyBlockRender(el);
      return;
    }
    if (state.queuedGen === activeGeneration) return;
    state.queuedGen = activeGeneration;
    pendingCount++;
    batchQueue.push({ el, srcText, gen: activeGeneration });
    renderOverlay();
    if (!batchFlushTimer) {
      batchFlushTimer = setTimeout(flushBatchQueue, 45);
    }
  };

  const flushBatchQueue = () => {
    batchFlushTimer = 0;
    while (activeWorkers < MAX_CONCURRENT_BATCHES && batchQueue.length > 0) {
      const chunk = [];
      let chars = 0;
      while (batchQueue.length > 0 && chunk.length < MAX_BATCH_ITEMS) {
        const next = batchQueue[0];
        if (chunk.length > 0 && chars + next.srcText.length > MAX_BATCH_CHARS) break;
        batchQueue.shift();
        if (next.gen === activeGeneration && next.el.isConnected) {
          chunk.push(next);
          chars += next.srcText.length;
        } else {
          pendingCount = Math.max(0, pendingCount - 1);
        }
      }
      if (chunk.length > 0) {
        void runTranslateChunk(chunk);
      }
    }
    renderOverlay();
  };

  const runTranslateChunk = async (chunk) => {
    activeWorkers++;
    const gen = chunk[0].gen;
    const retryItems = [];
    try {
      const res = await send({
        type: 'translate:batch',
        texts: chunk.map((c) => c.srcText),
        targetLang: prefs.targetLang || 'zh-CN',
      });
      if (gen !== activeGeneration) return;
      lastError = '';
      const translations = res?.translations || [];
      for (let i = 0; i < chunk.length; i++) {
        const item = chunk[i];
        const dst = (translations[i] || '').trim();
        const st = blockStore.get(item.el);
        if (st && dst) {
          st.transText = dst;
          applyBlockRender(item.el);
          doneCount++;
        } else if (st) {
          if ((st.retries || 0) < 1) {
            st.retries = (st.retries || 0) + 1;
            retryItems.push(item);
          } else {
            st.queuedGen = 0;
          }
        }
      }
    } catch (e) {
      if (gen === activeGeneration) {
        lastError = e instanceof Error ? e.message : String(e);
        for (const item of chunk) {
          const st = blockStore.get(item.el);
          if (!st) continue;
          if (chunk.length > 1 && (st.retries || 0) < 1) {
            st.retries = (st.retries || 0) + 1;
            retryItems.push(item);
          } else {
            // 释放队列标记，避免后续滚动或重切模式时永久卡死不译
            st.queuedGen = 0;
          }
        }
      }
    } finally {
      if (gen === activeGeneration) {
        pendingCount = Math.max(0, pendingCount - chunk.length);
        if (retryItems.length > 0 && pageState === 'active') {
          for (const it of retryItems) {
            pendingCount++;
            batchQueue.push(it);
          }
        }
      }
      activeWorkers = Math.max(0, activeWorkers - 1);
      renderOverlay();
      if (batchQueue.length > 0 && pageState === 'active') {
        if (!batchFlushTimer) batchFlushTimer = setTimeout(flushBatchQueue, retryItems.length ? 300 : 10);
      }
    }
  };

  const startPageTranslation = (mode) => {
    activeMode = mode || prefs.displayMode || 'bilingual';
    lastError = '';
    dockActivated = true;
    dockHidden = false;
    pillExpanded = true;

    // 已处于激活态：直接毫秒级重排已译段落，同时扫描新增/未完成段落
    if (pageState === 'active') {
      for (const el of trackedBlocks) {
        if (el.isConnected) applyBlockRender(el);
        else trackedBlocks.delete(el);
      }
      scanAndObserveBlocks(document.body);
      renderOverlay();
      return;
    }

    pageState = 'active';
    activeGeneration++;
    pendingCount = 0;
    doneCount = 0;
    batchQueue = [];

    for (const el of trackedBlocks) {
      if (!el.isConnected) {
        trackedBlocks.delete(el);
        continue;
      }
      const st = blockStore.get(el);
      if (st?.transText) {
        applyBlockRender(el);
        doneCount++;
      } else if (st) {
        st.queuedGen = 0;
        st.retries = 0;
      }
    }

    setupObservers();
    scanAndObserveBlocks(document.body);
    renderOverlay();
  };

  const restoreOriginalPage = (keepDock = true) => {
    pageState = 'idle';
    activeGeneration++;
    batchQueue = [];
    pendingCount = 0;
    lastError = '';
    if (keepDock) {
      dockActivated = true;
    }
    if (intersectionObs) {
      intersectionObs.disconnect();
      intersectionObs = null;
    }
    if (mutationObs) {
      mutationObs.disconnect();
      mutationObs = null;
    }
    for (const el of trackedBlocks) {
      if (!el.isConnected) continue;
      applyBlockRender(el);
    }
    document.querySelectorAll('[data-pem-it-trans="1"]').forEach((n) => n.remove());
    renderOverlay();
  };

  const setupObservers = () => {
    if (!intersectionObs && typeof IntersectionObserver === 'function') {
      intersectionObs = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting) {
              intersectionObs?.unobserve(entry.target);
              enqueueBlock(entry.target);
            }
          }
        },
        { rootMargin: '420px 0px' },
      );
    }
    if (!mutationObs && typeof MutationObserver === 'function') {
      let mutTimer = 0;
      mutationObs = new MutationObserver((records) => {
        if (typeof location === 'undefined' || pageState !== 'active') return;
        const hasAdded = records.some((r) =>
          Array.from(r.addedNodes).some(
            (n) =>
              n.nodeType === 1 &&
              n.id !== 'pem-immersive-translate' &&
              n.id !== 'pem-web-assist' &&
              n.getAttribute?.('data-pem-it-trans') !== '1' &&
              n.getAttribute?.('data-pem-it-inline-seg') !== '1',
          ),
        );
        if (!hasAdded || mutTimer) return;
        mutTimer = setTimeout(() => {
          mutTimer = 0;
          if (pageState === 'active' && document.body) scanAndObserveBlocks(document.body);
        }, 280);
      });
      mutationObs.observe(document.documentElement, { childList: true, subtree: true });
    }
  };

  const scanAndObserveBlocks = (rootNode) => {
    const blocks = findEligibleBlocks(rootNode);
    const vh = window.innerHeight || 800;
    for (const el of blocks) {
      const st = blockStore.get(el);
      if (st?.transText) {
        trackedBlocks.add(el);
        applyBlockRender(el);
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect.top < vh + 380 && rect.bottom > -200) {
        enqueueBlock(el);
      } else if (intersectionObs) {
        intersectionObs.observe(el);
      } else {
        enqueueBlock(el);
      }
    }
  };

  // -------------------- 输入框内容一键替换为对方语言 --------------------
  let lastSpaceEl = null;
  let spaceCount = 0;
  let lastSpaceAt = 0;
  let lastCompEndAt = 0;
  let inputTranslating = false;

  const isEligibleInputTarget = (el) => {
    if (!el || !(el instanceof HTMLElement)) return false;
    if (el.closest('#pem-web-assist, #pem-immersive-translate')) return false;
    if (el instanceof HTMLTextAreaElement) {
      return !el.readOnly && !el.disabled;
    }
    if (el instanceof HTMLInputElement) {
      if (el.readOnly || el.disabled) return false;
      if (el.getAttribute('data-pem-pw-tracked') === '1') return false;
      const t = (el.type || 'text').toLowerCase();
      if (!['text', 'search', 'email', 'url', 'tel'].includes(t)) return false;
      const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
      if (ac.includes('password') || ac === 'one-time-code') return false;
      if (el.maxLength > 0 && el.maxLength <= 6) return false;
      return true;
    }
    if (el.isContentEditable) return true;
    return false;
  };

  const readEditableText = (el) => {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      return el.value || '';
    }
    return el.innerText || el.textContent || '';
  };

  const writeEditableText = (el, nextText) => {
    el.focus();
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      const proto =
        el instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, nextText);
      else el.value = nextText;
      try {
        el.setSelectionRange(nextText.length, nextText.length);
      } catch {
        /* email/number input ignore */
      }
      el.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          inputType: 'insertReplacementText',
          data: nextText,
        }),
      );
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }

    if (el.isContentEditable) {
      try {
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        sel?.removeAllRanges();
        sel?.addRange(range);
        const ok =
          typeof document.execCommand === 'function' &&
          document.execCommand('insertText', false, nextText);
        if (!ok || (el.innerText || el.textContent || '').trim() !== nextText.trim()) {
          el.textContent = nextText;
          el.dispatchEvent(
            new InputEvent('input', {
              bubbles: true,
              inputType: 'insertReplacementText',
              data: nextText,
            }),
          );
        }
      } catch {
        el.textContent = nextText;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
  };

  const showInputBadge = (el, text, tone = 'info', autoHideMs = 0) => {
    clearTimeout(inputBadgeTimer);
    const r = el.getBoundingClientRect();
    inputBadge = {
      top: Math.max(8, r.top - 28),
      left: Math.max(8, Math.min((window.innerWidth || 1200) - 180, r.right - 140)),
      text,
      tone,
    };
    renderOverlay();
    if (autoHideMs > 0) {
      inputBadgeTimer = setTimeout(() => {
        inputBadge = null;
        renderOverlay();
      }, autoHideMs);
    }
  };

  const translateFocusedInput = async (el) => {
    if (inputTranslating || !isEligibleInputTarget(el)) return;
    const raw = readEditableText(el);
    if (!raw || !raw.trim()) return;
    const { cleanText, targetLang } = resolveInputPlan(raw);
    if (!cleanText) return;

    inputTranslating = true;
    showInputBadge(el, `翻译中 → ${targetLang}…`, 'info');
    try {
      const res = await send({
        type: 'translate:batch',
        texts: [cleanText],
        targetLang,
      });
      const out = (res?.translations?.[0] || '').trim();
      if (out) {
        writeEditableText(el, out);
        showInputBadge(el, `已译为 ${targetLang}`, 'ok', 1500);
      } else {
        showInputBadge(el, '未获取到译文', 'err', 1800);
      }
    } catch (e) {
      showInputBadge(el, e instanceof Error ? e.message : '翻译失败', 'err', 2400);
    } finally {
      inputTranslating = false;
    }
  };

  document.addEventListener(
    'compositionend',
    () => {
      lastCompEndAt = Date.now();
    },
    true,
  );

  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape') {
        if (selectionChip || selectionCard || imageModal) {
          selectionChip = null;
          selectionCard = null;
          imageModal = null;
          renderOverlay();
          return;
        }
      }

      const trig = prefs.inputTrigger || 'both';
      if (trig === 'off') return;
      if (e.isComposing || e.keyCode === 229) return;

      const target = e.target;
      if (!isEligibleInputTarget(target)) {
        spaceCount = 0;
        return;
      }

      if (
        (trig === 'alt-t' || trig === 'both') &&
        e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.shiftKey &&
        (e.code === 'KeyT' || e.key === 't' || e.key === 'T')
      ) {
        e.preventDefault();
        e.stopPropagation();
        spaceCount = 0;
        void translateFocusedInput(target);
        return;
      }

      if (trig === 'triple-space' || trig === 'both') {
        if (e.key === ' ' && !e.ctrlKey && !e.altKey && !e.metaKey) {
          const now = Date.now();
          if (now - lastCompEndAt < 75) return;
          if (lastSpaceEl === target && now - lastSpaceAt <= 650) {
            spaceCount++;
          } else {
            lastSpaceEl = target;
            spaceCount = 1;
          }
          lastSpaceAt = now;

          if (spaceCount >= 3) {
            spaceCount = 0;
            const currentVal = readEditableText(target);
            if (currentVal.trim().length > 0) {
              e.preventDefault();
              e.stopPropagation();
              void translateFocusedInput(target);
            }
          }
        } else if (e.key !== 'Shift') {
          spaceCount = 0;
        }
      }
    },
    true,
  );

  // -------------------- 类 Google 两段式划词翻译（先出轻图标，点击再展译文浮卡） --------------------
  const runSelectionTranslation = async (text, targetLang, anchorRect) => {
    const clean = String(text || '').trim();
    if (!clean || clean.length > 3600) return;
    const tl = targetLang || resolveSelectionTargetLang(clean);
    const rect =
      anchorRect ||
      (() => {
        try {
          const sel = window.getSelection();
          return sel && sel.rangeCount > 0 ? sel.getRangeAt(0).getBoundingClientRect() : null;
        } catch {
          return null;
        }
      })();
    const vw = window.innerWidth || 1200;
    const vh = window.innerHeight || 800;
    const cardW = Math.min(360, vw - 24);
    const x = Math.max(12, Math.min(vw - cardW - 12, rect?.left ?? 120));
    const preferBelow = (rect?.bottom ?? 120) + 10;
    const y =
      preferBelow + 180 <= vh
        ? Math.max(12, preferBelow)
        : Math.max(12, (rect?.top ?? 180) - 180);

    selectionChip = null;
    selectionCard = {
      x,
      y,
      src: clean,
      dst: '',
      targetLang: tl,
      loading: true,
      err: '',
      copied: false,
    };
    renderOverlay();

    try {
      const res = await send({
        type: 'translate:batch',
        texts: [clean],
        targetLang: tl,
      });
      if (!selectionCard || selectionCard.src !== clean || selectionCard.targetLang !== tl) return;
      selectionCard = {
        ...selectionCard,
        dst: (res?.translations?.[0] || '').trim(),
        loading: false,
        err: '',
      };
    } catch (e) {
      if (!selectionCard || selectionCard.src !== clean) return;
      selectionCard = {
        ...selectionCard,
        loading: false,
        err: e instanceof Error ? e.message : String(e),
      };
    }
    renderOverlay();
  };

  const showSelectionChipIfNeeded = (eTarget) => {
    if (prefs.selectionTranslate === false) return;
    if (host && (eTarget === host || host.contains(eTarget))) return;
    if (isEligibleInputTarget(eTarget)) return;
    setTimeout(() => {
      const sel = window.getSelection();
      const txt = (sel?.toString() || '').trim();
      if (txt.length >= 2 && txt.length <= 3600 && isMeaningfulText(txt)) {
        const r = sel && sel.rangeCount > 0 ? sel.getRangeAt(0).getBoundingClientRect() : null;
        if (r && (r.width > 0 || r.height > 0)) {
          const vw = window.innerWidth || 1200;
          const vh = window.innerHeight || 800;
          const chipX = Math.max(10, Math.min(vw - 44, r.left + r.width / 2 - 15));
          const chipY = r.top > 46 ? r.top - 38 : Math.min(vh - 44, r.bottom + 8);
          selectionChip = {
            x: Math.round(chipX),
            y: Math.round(chipY),
            text: txt,
            anchorRect: {
              left: r.left,
              top: r.top,
              right: r.right,
              bottom: r.bottom,
              width: r.width,
              height: r.height,
            },
          };
          renderOverlay();
          return;
        }
      }
      if (selectionChip) {
        selectionChip = null;
        renderOverlay();
      }
    }, 24);
  };

  document.addEventListener('mouseup', (e) => {
    if (e.button !== 0) return;
    showSelectionChipIfNeeded(e.target);
  });

  document.addEventListener('mousedown', (e) => {
    if (host && (e.target === host || host.contains(e.target))) return;
    if (selectionChip || selectionCard) {
      selectionChip = null;
      selectionCard = null;
      renderOverlay();
    }
  });

  // -------------------- 网页图片翻译（大图悬浮「译图」+ 右键菜单 + 页内覆盖/对照面板） --------------------
  const isTranslatableImageEl = (el) => {
    if (!el || el.tagName !== 'IMG' || !el.isConnected) return false;
    if (el.closest('#pem-web-assist, #pem-immersive-translate, nav, .AppHeader, .Header')) return false;
    if (!el.complete || (el.naturalWidth > 0 && el.naturalWidth < 100)) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 120 || r.height < 80) return false;
    const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
    if (/\b(avatar|emoji|icon|favicon|logo)\b/.test(cls) && r.width < 180) return false;
    return true;
  };

  const captureImgToPayload = (imgEl, explicitSrcUrl) => {
    const srcUrl = explicitSrcUrl || imgEl?.currentSrc || imgEl?.src || '';
    const rect = imgEl?.getBoundingClientRect?.();
    const cropRect =
      rect && rect.width >= 20 && rect.height >= 20
        ? {
            x: Math.max(0, rect.left),
            y: Math.max(0, rect.top),
            width: Math.min((window.innerWidth || 1200) - Math.max(0, rect.left), rect.width),
            height: Math.min((window.innerHeight || 800) - Math.max(0, rect.top), rect.height),
            dpr: window.devicePixelRatio || 1,
          }
        : undefined;

    if (imgEl && imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0) {
      try {
        const maxDim = 1400;
        const scale = Math.min(1, maxDim / Math.max(imgEl.naturalWidth, imgEl.naturalHeight));
        const w = Math.max(1, Math.round(imgEl.naturalWidth * scale));
        const h = Math.max(1, Math.round(imgEl.naturalHeight * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(imgEl, 0, 0, w, h);
          const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
          if (dataUrl && dataUrl.startsWith('data:image/')) {
            return { dataUrl, imageUrl: srcUrl, width: w, height: h, cropRect };
          }
        }
      } catch {
        // 跨域画布污染时交由 background fetch 或 captureVisibleTab 裁切
      }
    }
    return {
      imageUrl: srcUrl,
      width: imgEl?.naturalWidth || Math.round(rect?.width || 0) || undefined,
      height: imgEl?.naturalHeight || Math.round(rect?.height || 0) || undefined,
      cropRect,
    };
  };

  const triggerImageTranslate = async (imgEl, explicitSrcUrl, explicitTargetLang) => {
    let targetImg = imgEl;
    if (!targetImg && explicitSrcUrl) {
      targetImg = Array.from(document.querySelectorAll('img')).find(
        (im) => im.currentSrc === explicitSrcUrl || im.src === explicitSrcUrl,
      );
    }
    const payload = captureImgToPayload(targetImg, explicitSrcUrl);
    const displaySrc = payload.dataUrl || payload.imageUrl;
    if (!displaySrc) return;
    const tl = explicitTargetLang || prefs.targetLang || 'zh-CN';

    hoverImgChip = null;
    imageModal = {
      srcUrl: payload.imageUrl || displaySrc,
      dataUrl: payload.dataUrl || '',
      displaySrc,
      imgEl: targetImg || null,
      viewMode: 'overlay',
      targetLang: tl,
      loading: true,
      err: '',
      result: null,
      copied: false,
    };
    renderOverlay();

    try {
      const res = await send({
        type: 'translate:image',
        dataUrl: payload.dataUrl,
        imageUrl: payload.imageUrl,
        width: payload.width,
        height: payload.height,
        cropRect: payload.cropRect,
        targetLang: tl,
      });
      if (!imageModal || imageModal.targetLang !== tl) return;
      imageModal = {
        ...imageModal,
        loading: false,
        err: '',
        result: res,
        viewMode: res?.regions?.some((r) => r.box) ? 'overlay' : 'text',
      };
    } catch (e) {
      if (!imageModal) return;
      imageModal = {
        ...imageModal,
        loading: false,
        err: e instanceof Error ? e.message : String(e),
      };
    }
    renderOverlay();
  };

  document.addEventListener(
    'mouseover',
    (e) => {
      if (prefs.imageTranslate === false || imageModal) return;
      const t = e.target;
      if (host && (t === host || host.contains(t))) {
        clearTimeout(hoverImgHideTimer);
        return;
      }
      if (t instanceof HTMLImageElement && isTranslatableImageEl(t)) {
        clearTimeout(hoverImgHideTimer);
        hoveredImg = t;
        const r = t.getBoundingClientRect();
        hoverImgChip = {
          left: Math.max(8, Math.min((window.innerWidth || 1200) - 72, Math.round(r.right - 64))),
          top: Math.max(8, Math.min((window.innerHeight || 800) - 36, Math.round(r.top + 8))),
          img: t,
        };
        renderOverlay();
      } else if (hoverImgChip && t !== hoveredImg) {
        clearTimeout(hoverImgHideTimer);
        hoverImgHideTimer = setTimeout(() => {
          hoveredImg = null;
          hoverImgChip = null;
          renderOverlay();
        }, 260);
      }
    },
    true,
  );

  // -------------------- 悬浮球位置持久化与视口夹紧 --------------------
  const clampDockPosition = (left, top, width, height) => {
    const vw = window.innerWidth || 1200;
    const vh = window.innerHeight || 800;
    const margin = 8;
    const maxLeft = Math.max(margin, vw - width - margin);
    const maxTop = Math.max(margin, vh - height - margin);
    return {
      left: Math.round(Math.max(margin, Math.min(maxLeft, left))),
      top: Math.round(Math.max(margin, Math.min(maxTop, top))),
    };
  };

  const applyDockPosition = (dockEl) => {
    if (!dockEl) return;
    const vw = window.innerWidth || 1200;
    const vh = window.innerHeight || 800;
    const w = dockEl.offsetWidth || (pillExpanded || pageState === 'active' ? 248 : 42);
    const h = dockEl.offsetHeight || 36;
    let targetLeft;
    let targetTop;
    if (dockPos) {
      targetLeft = dockPos.left;
      targetTop = dockPos.top;
    } else if (dockPosRatio) {
      targetLeft = Math.round(dockPosRatio.xRatio * Math.max(1, vw - w));
      targetTop = Math.round(dockPosRatio.yRatio * Math.max(1, vh - h));
    } else {
      targetLeft = vw - w - 14;
      targetTop = Math.round(vh * 0.42);
    }
    const clamped = clampDockPosition(targetLeft, targetTop, w, h);
    dockPos = clamped;
    dockEl.style.left = `${clamped.left}px`;
    dockEl.style.top = `${clamped.top}px`;
  };

  const persistDockPosition = (left, top, width, height) => {
    const vw = window.innerWidth || 1200;
    const vh = window.innerHeight || 800;
    const xRatio = Math.max(0, Math.min(1, left / Math.max(1, vw - width)));
    const yRatio = Math.max(0, Math.min(1, top / Math.max(1, vh - height)));
    dockPosRatio = { xRatio, yRatio };
    try {
      chrome.storage?.local?.set?.({ [DOCK_POS_STORAGE_KEY]: dockPosRatio });
    } catch {
      /* ignore */
    }
  };

  const loadDockPosition = () => {
    try {
      chrome.storage?.local?.get?.(DOCK_POS_STORAGE_KEY, (stored) => {
        const saved = stored?.[DOCK_POS_STORAGE_KEY];
        if (
          saved &&
          typeof saved.xRatio === 'number' &&
          typeof saved.yRatio === 'number' &&
          Number.isFinite(saved.xRatio) &&
          Number.isFinite(saved.yRatio)
        ) {
          dockPosRatio = saved;
          dockPos = null;
          const dockEl = shadowRoot?.querySelector('.dock');
          if (dockEl) applyDockPosition(dockEl);
        }
      });
    } catch {
      /* ignore */
    }
  };

  window.addEventListener('resize', () => {
    const dockEl = shadowRoot?.querySelector('.dock');
    if (dockEl) {
      if (dockPosRatio) dockPos = null;
      applyDockPosition(dockEl);
    }
    if (hoverImgChip) {
      hoverImgChip = null;
      renderOverlay();
    }
  });

  // -------------------- Closed Shadow DOM 悬浮胶囊、划词浮卡与图片翻译面板 --------------------
  const ICON_LANG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="m5 8 6 6"/><path d="m4 14 6-6 2-3"/><path d="M2 5h12"/><path d="M7 2h1"/><path d="m22 22-5-10-5 10"/><path d="M14 18h6"/></svg>`;
  const ICON_BILINGUAL = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M4 6h16"/><path d="M4 11h11"/><path d="M7 16h13"/><path d="M7 20h9"/></svg>`;
  const ICON_REPLACE = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m17 3 4 4-4 4"/><path d="M3 11V9a2 2 0 0 1 2-2h16"/><path d="m7 21-4-4 4-4"/><path d="M21 13v2a2 2 0 0 1-2 2H3"/></svg>`;
  const ICON_IMAGE = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/></svg>`;

  const OVERLAY_CSS = `
    :host {
      all: initial;
      --it-surface: rgba(255, 255, 255, 0.94);
      --it-border: rgba(15, 23, 42, 0.1);
      --it-shadow: 0 12px 32px -8px rgba(15, 23, 42, 0.18), 0 2px 6px -1px rgba(15, 23, 42, 0.08);
      --it-track: rgba(15, 23, 42, 0.06);
      --it-fg: #1e293b;
      --it-muted: #64748b;
      --it-hover: rgba(15, 23, 42, 0.06);
      --it-brand: #0d9488;
      --it-brand-soft: rgba(13, 148, 136, 0.13);
    }
    @media (prefers-color-scheme: dark) {
      :host {
        --it-surface: rgba(20, 25, 35, 0.93);
        --it-border: rgba(255, 255, 255, 0.12);
        --it-shadow: 0 16px 36px -8px rgba(0, 0, 0, 0.56), 0 2px 8px -1px rgba(0, 0, 0, 0.34);
        --it-track: rgba(255, 255, 255, 0.09);
        --it-fg: #e2e8f0;
        --it-muted: #94a3b8;
        --it-hover: rgba(255, 255, 255, 0.09);
        --it-brand: #14b8a6;
        --it-brand-soft: rgba(20, 184, 166, 0.2);
      }
    }
    .dock {
      position: fixed;
      z-index: 2147483645;
      font: 12px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
      -webkit-user-select: none;
      user-select: none;
      touch-action: none;
    }
    .dock.dragging {
      cursor: grabbing !important;
      opacity: 0.96;
    }
    .dock.dragging * {
      cursor: grabbing !important;
    }
    .ball-shell {
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 4px;
      border-radius: 999px;
      background: var(--it-surface);
      backdrop-filter: blur(14px) saturate(160%);
      -webkit-backdrop-filter: blur(14px) saturate(160%);
      border: 1px solid var(--it-border);
      box-shadow: var(--it-shadow);
      cursor: grab;
    }
    .ball-btn {
      all: unset;
      cursor: grab;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 28px;
      padding: 0 9px 0 5px;
      border-radius: 999px;
      color: var(--it-fg);
      font-size: 11.5px;
      font-weight: 650;
    }
    .ball-btn:hover {
      background: var(--it-hover);
    }
    .bar {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 4px 5px 4px 6px;
      border-radius: 12px;
      background: var(--it-surface);
      backdrop-filter: blur(16px) saturate(160%);
      -webkit-backdrop-filter: blur(16px) saturate(160%);
      border: 1px solid var(--it-border);
      box-shadow: var(--it-shadow);
      cursor: grab;
    }
    .brand-mark {
      all: unset;
      cursor: grab;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 24px;
      height: 24px;
      border-radius: 8px;
      background: var(--it-brand-soft);
      color: var(--it-brand);
      position: relative;
      flex-shrink: 0;
    }
    .brand-mark:focus-visible {
      outline: 2px solid var(--it-brand);
      outline-offset: 1px;
    }
    .brand-mark.busy::after {
      content: "";
      position: absolute;
      right: -1px;
      top: -1px;
      width: 6px;
      height: 6px;
      border-radius: 999px;
      background: var(--it-brand);
      animation: it-pulse 1s ease-in-out infinite;
    }
    @keyframes it-pulse {
      0%, 100% { transform: scale(0.85); opacity: 0.55; }
      50% { transform: scale(1.2); opacity: 1; }
    }
    .seg-track {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      padding: 2.5px;
      border-radius: 9px;
      background: var(--it-track);
    }
    .seg-btn {
      all: unset;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
      height: 24px;
      padding: 0 9px;
      border-radius: 7px;
      font-size: 11.5px;
      font-weight: 650;
      color: var(--it-muted);
      white-space: nowrap;
      transition: background .14s ease, color .14s ease, box-shadow .14s ease;
    }
    .seg-btn:hover {
      color: var(--it-fg);
      background: var(--it-hover);
    }
    .seg-btn.on {
      background: #0d9488;
      color: #ffffff;
      box-shadow: 0 2px 6px -1px rgba(13, 148, 136, 0.42);
    }
    .close-btn {
      all: unset;
      cursor: pointer;
      width: 22px;
      height: 22px;
      display: grid;
      place-items: center;
      border-radius: 7px;
      color: var(--it-muted);
      font-size: 14px;
      line-height: 1;
      transition: background .12s, color .12s;
    }
    .close-btn:hover {
      background: var(--it-hover);
      color: var(--it-fg);
    }
    .stat {
      font-size: 10.5px;
      font-weight: 600;
      color: var(--it-brand);
      padding: 0 2px;
      font-variant-numeric: tabular-nums;
    }
    .err {
      max-width: 140px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 10.5px;
      color: #e11d48;
      padding: 0 2px;
    }
    .in-badge {
      position: fixed;
      z-index: 2147483646;
      padding: 3.5px 10px;
      border-radius: 999px;
      font: 600 11px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      color: #fff;
      background: #0d9488;
      box-shadow: 0 6px 18px -4px rgba(13, 148, 136, 0.38);
      pointer-events: none;
    }
    .in-badge.err { background: #e11d48; }

    /* 类 Google 划词悬浮小图标 */
    .sel-chip {
      all: unset;
      position: fixed;
      z-index: 2147483646;
      width: 30px;
      height: 30px;
      display: grid;
      place-items: center;
      border-radius: 9px;
      cursor: pointer;
      background: var(--it-surface);
      color: var(--it-brand);
      border: 1px solid var(--it-border);
      box-shadow: var(--it-shadow);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      transition: transform .12s ease, border-color .12s ease;
    }
    .sel-chip:hover {
      transform: scale(1.07);
      border-color: var(--it-brand);
    }

    /* 独立划词译文浮卡 */
    .sel-card {
      position: fixed;
      z-index: 2147483646;
      width: 356px;
      max-width: calc(100vw - 24px);
      border-radius: 13px;
      background: var(--it-surface);
      backdrop-filter: blur(16px) saturate(160%);
      -webkit-backdrop-filter: blur(16px) saturate(160%);
      border: 1px solid var(--it-border);
      color: var(--it-fg);
      padding: 10px 12px 12px;
      font: 12.5px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      box-shadow: var(--it-shadow);
    }
    .sel-hd {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 8px;
      padding-bottom: 6px;
      border-bottom: 1px solid var(--it-border);
    }
    .sel-brand {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 11.5px;
      font-weight: 700;
      color: var(--it-brand);
    }
    .lang-sel {
      height: 22px;
      padding: 0 6px;
      border-radius: 6px;
      border: 1px solid var(--it-border);
      background: var(--it-track);
      color: var(--it-fg);
      font-size: 11px;
      font-weight: 600;
      outline: none;
      cursor: pointer;
    }
    .sel-body {
      max-height: 210px;
      overflow-y: auto;
      white-space: pre-wrap;
      word-break: break-word;
      font-size: 13px;
      line-height: 1.6;
      scrollbar-width: thin;
    }

    /* 图片悬浮「译图」按钮 */
    .img-chip {
      all: unset;
      position: fixed;
      z-index: 2147483645;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      height: 26px;
      padding: 0 8px;
      border-radius: 8px;
      cursor: pointer;
      background: var(--it-surface);
      color: var(--it-fg);
      border: 1px solid var(--it-border);
      box-shadow: var(--it-shadow);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      font: 600 11px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    .img-chip:hover {
      border-color: var(--it-brand);
      color: var(--it-brand);
    }

    /* 页内图片翻译查看面板 */
    .img-backdrop {
      position: fixed;
      inset: 0;
      z-index: 2147483646;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      background: rgba(15, 23, 42, 0.56);
      backdrop-filter: blur(4px);
      font: 12.5px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    .img-modal {
      display: flex;
      flex-direction: column;
      width: min(920px, calc(100vw - 32px));
      max-height: calc(100vh - 40px);
      border-radius: 14px;
      background: var(--it-surface);
      border: 1px solid var(--it-border);
      color: var(--it-fg);
      box-shadow: var(--it-shadow);
      overflow: hidden;
    }
    .img-modal-hd {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 10px 14px;
      border-bottom: 1px solid var(--it-border);
      flex-shrink: 0;
    }
    .img-modal-body {
      flex: 1;
      min-height: 0;
      overflow: auto;
      padding: 14px;
      scrollbar-width: thin;
    }
    .img-stage-wrap {
      display: flex;
      justify-content: center;
      align-items: flex-start;
    }
    .img-stage {
      position: relative;
      display: inline-block;
      max-width: 100%;
      line-height: 0;
      border-radius: 8px;
      overflow: hidden;
      border: 1px solid var(--it-border);
    }
    .img-stage img {
      display: block;
      max-width: 100%;
      max-height: calc(100vh - 180px);
      width: auto;
      height: auto;
    }
    .img-box {
      position: absolute;
      box-sizing: border-box;
      display: flex;
      align-items: center;
      padding: 2px 7px;
      border-radius: 5px;
      background: #0f172a;
      color: #ffffff;
      font-size: 13px;
      line-height: 1.28;
      font-weight: 600;
      overflow: hidden;
      word-break: break-word;
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.28);
    }
    .img-text-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      gap: 12px;
    }
    .img-text-pane {
      border: 1px solid var(--it-border);
      border-radius: 10px;
      padding: 10px 12px;
      background: var(--it-track);
      white-space: pre-wrap;
      word-break: break-word;
      font-size: 12.5px;
      line-height: 1.6;
      max-height: 55vh;
      overflow: auto;
    }
    .img-pane-title {
      font-size: 11px;
      font-weight: 700;
      color: var(--it-muted);
      margin-bottom: 6px;
    }
  `;

  const ensureShadow = () => {
    if (shadowRoot && host?.isConnected) return shadowRoot;
    host = document.createElement('div');
    host.id = 'pem-immersive-translate';
    shadowRoot = host.attachShadow({ mode: 'closed' });
    for (const evt of ['click', 'mousedown', 'mouseup', 'pointerdown', 'keydown']) {
      shadowRoot.addEventListener(evt, (e) => e.stopPropagation());
    }
    document.documentElement.appendChild(host);
    return shadowRoot;
  };

  const destroyShadow = () => {
    if (host) {
      host.remove();
      host = null;
      shadowRoot = null;
    }
  };

  const isOriginMuted = () => {
    try {
      return (prefs.mutedOrigins || []).includes(location.origin);
    } catch {
      return false;
    }
  };

  const attachDockDrag = (dockEl) => {
    if (!dockEl) return;
    let dragging = false;
    let pointerId = -1;
    let startX = 0;
    let startY = 0;
    let startLeft = 0;
    let startTop = 0;
    let moved = false;

    const onMove = (e) => {
      if (pointerId !== -1 && e.pointerId !== pointerId) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (!moved && Math.hypot(dx, dy) < 5) return;
      moved = true;
      dragging = true;
      dockEl.classList.add('dragging');
      const w = dockEl.offsetWidth || 42;
      const h = dockEl.offsetHeight || 36;
      const next = clampDockPosition(startLeft + dx, startTop + dy, w, h);
      dockPos = next;
      dockEl.style.left = `${next.left}px`;
      dockEl.style.top = `${next.top}px`;
    };

    const finishDrag = () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', finishDrag, true);
      window.removeEventListener('pointercancel', finishDrag, true);
      if (dragging) {
        dockEl.classList.remove('dragging');
        suppressClickUntil = Date.now() + 80;
        if (dockPos) {
          persistDockPosition(dockPos.left, dockPos.top, dockEl.offsetWidth || 42, dockEl.offsetHeight || 36);
        }
      }
      dragging = false;
      pointerId = -1;
      moved = false;
    };

    dockEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      // 新的按下事件一定是全新交互，立即清除上一次拖拽的防误触锁
      suppressClickUntil = 0;
      const r = dockEl.getBoundingClientRect();
      pointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      startLeft = r.left;
      startTop = r.top;
      moved = false;
      dragging = false;
      window.addEventListener('pointermove', onMove, true);
      window.addEventListener('pointerup', finishDrag, true);
      window.addEventListener('pointercancel', finishDrag, true);
    });

    // 键盘方向键微调悬浮球位置（遵循无障碍可键盘移动规范）
    const handleBtn = dockEl.querySelector('[data-it-drag-handle="1"]');
    handleBtn?.addEventListener('keydown', (e) => {
      const step = 16;
      let dx = 0;
      let dy = 0;
      if (e.key === 'ArrowLeft') dx = -step;
      else if (e.key === 'ArrowRight') dx = step;
      else if (e.key === 'ArrowUp') dy = -step;
      else if (e.key === 'ArrowDown') dy = step;
      else return;
      e.preventDefault();
      const r = dockEl.getBoundingClientRect();
      const next = clampDockPosition(r.left + dx, r.top + dy, dockEl.offsetWidth || 42, dockEl.offsetHeight || 36);
      dockPos = next;
      dockEl.style.left = `${next.left}px`;
      dockEl.style.top = `${next.top}px`;
      persistDockPosition(next.left, next.top, dockEl.offsetWidth || 42, dockEl.offsetHeight || 36);
    });
  };

  const renderLangOptions = (selected) =>
    TARGET_LANG_OPTIONS.map(
      (l) => `<option value="${esc(l.code)}" ${l.code === selected ? 'selected' : ''}>${esc(l.label)}</option>`,
    ).join('');

  const renderOverlay = () => {
    const showDock =
      !dockHidden &&
      (pageState === 'active' ||
        dockActivated ||
        (prefs.enabled && prefs.floatingBall && !isOriginMuted()));

    if (!showDock && !selectionChip && !selectionCard && !inputBadge && !hoverImgChip && !imageModal) {
      destroyShadow();
      return;
    }

    const r = ensureShadow();
    let dockHtml = '';
    if (showDock) {
      if (pillExpanded) {
        dockHtml = `
          <div class="dock">
            <div class="bar">
              <button type="button" class="brand-mark ${pendingCount > 0 ? 'busy' : ''}" data-it-drag-handle="1" data-it-act="toggle-collapse" aria-label="拖动翻译悬浮栏，或点击折叠，使用方向键可微调位置" title="拖动位置 / 点击收起（${esc(prefs.providerLabel)}）">${ICON_LANG}</button>
              <div class="seg-track" role="group" aria-label="翻译显示模式">
                <button type="button" class="seg-btn ${pageState !== 'active' ? 'on' : ''}" data-it-act="restore" title="还原网页原文">原文</button>
                <button type="button" class="seg-btn ${pageState === 'active' && activeMode === 'bilingual' ? 'on' : ''}" data-it-act="mode-bilingual" title="原文下方双语对照">${ICON_BILINGUAL}<span>双语</span></button>
                <button type="button" class="seg-btn ${pageState === 'active' && activeMode === 'replace' ? 'on' : ''}" data-it-act="mode-replace" title="直接替换原文">${ICON_REPLACE}<span>替换</span></button>
              </div>
              ${
                pendingCount > 0
                  ? `<span class="stat">${doneCount}/${doneCount + pendingCount}</span>`
                  : ''
              }
              ${lastError ? `<span class="err" title="${esc(lastError)}">${esc(lastError)}</span>` : ''}
              <button type="button" class="close-btn" data-it-act="hide-dock" aria-label="隐藏悬浮栏" title="隐藏悬浮栏">×</button>
            </div>
          </div>
        `;
      } else {
        dockHtml = `
          <div class="dock">
            <div class="ball-shell">
              <button type="button" class="ball-btn" data-it-drag-handle="1" data-it-act="quick-translate" aria-label="拖动或点击翻译当前页" title="拖动位置 / 点击${pageState === 'active' ? '展开控制栏' : '翻译'}（${esc(prefs.providerLabel)}）">
                <span class="brand-mark ${pendingCount > 0 ? 'busy' : ''}">${ICON_LANG}</span>
                <span>${pageState === 'active' ? (activeMode === 'replace' ? '替换' : '双语') : '翻译'}</span>
              </button>
              <button type="button" class="close-btn" data-it-act="hide-dock" aria-label="隐藏悬浮球" title="隐藏悬浮球">×</button>
            </div>
          </div>
        `;
      }
    }

    const badgeHtml = inputBadge
      ? `<div class="in-badge ${inputBadge.tone === 'err' ? 'err' : ''}" style="top:${inputBadge.top}px;left:${inputBadge.left}px">${esc(inputBadge.text)}</div>`
      : '';

    const chipHtml =
      selectionChip && !selectionCard
        ? `<button type="button" class="sel-chip" data-it-act="open-sel" style="left:${selectionChip.x}px;top:${selectionChip.y}px" aria-label="翻译选中文本" title="翻译选中文本">${ICON_LANG}</button>`
        : '';

    const selHtml = selectionCard
      ? `<div class="sel-card" style="left:${selectionCard.x}px;top:${selectionCard.y}px">
          <div class="sel-hd">
            <span class="sel-brand">${ICON_LANG}<span>${esc(prefs.providerLabel)}</span></span>
            <div style="display:flex;gap:5px;align-items:center">
              <select class="lang-sel" data-it-sel-lang="1" aria-label="目标语言">${renderLangOptions(selectionCard.targetLang)}</select>
              ${
                selectionCard.dst
                  ? `<button type="button" class="seg-btn" style="height:22px;padding:0 7px" data-it-act="copy-sel">${selectionCard.copied ? '已复制' : '复制'}</button>`
                  : ''
              }
              <button type="button" class="close-btn" data-it-act="close-sel" aria-label="关闭">×</button>
            </div>
          </div>
          <div class="sel-body">${
            selectionCard.loading
              ? '正在翻译…'
              : selectionCard.err
                ? `<span style="color:#e11d48">${esc(selectionCard.err)}</span>`
                : esc(selectionCard.dst || '未获取到译文')
          }</div>
        </div>`
      : '';

    const imgChipHtml =
      hoverImgChip && !imageModal
        ? `<button type="button" class="img-chip" data-it-act="translate-hover-img" style="left:${hoverImgChip.left}px;top:${hoverImgChip.top}px" title="翻译此图片">${ICON_IMAGE}<span>译图</span></button>`
        : '';

    let imgModalHtml = '';
    if (imageModal) {
      const m = imageModal;
      const regions = m.result?.regions || [];
      const hasBoxes = regions.some((rg) => rg.box);
      const overlayBoxesHtml =
        m.viewMode === 'overlay' && hasBoxes
          ? regions
              .filter((rg) => rg.box && rg.dst)
              .map((rg) => {
                const b = rg.box;
                const leftPct = (b.x * 100).toFixed(2);
                const topPct = (b.y * 100).toFixed(2);
                const widthPct = Math.max(8, b.w * 100).toFixed(2);
                const heightPct = Math.max(3.5, b.h * 100).toFixed(2);
                return `<div class="img-box" style="left:${leftPct}%;top:${topPct}%;min-width:${widthPct}%;min-height:${heightPct}%" title="${esc(rg.src)}">${esc(rg.dst)}</div>`;
              })
              .join('')
          : '';

      let bodyInner = '';
      if (m.loading) {
        bodyInner = `
          <div class="img-stage-wrap">
            <div class="img-stage"><img src="${esc(m.displaySrc)}" alt="" /></div>
          </div>
          <div style="margin-top:12px;text-align:center;color:var(--it-brand);font-weight:600">正在识别并翻译图片中的文字…</div>
        `;
      } else if (m.err) {
        bodyInner = `<div style="padding:18px;color:#e11d48;text-align:center;font-weight:600">${esc(m.err)}</div>`;
      } else if (regions.length === 0) {
        bodyInner = `
          <div class="img-stage-wrap">
            <div class="img-stage"><img src="${esc(m.displaySrc)}" alt="" /></div>
          </div>
          <div style="margin-top:12px;text-align:center;color:var(--it-muted)">未在图片中识别到可翻译文字</div>
        `;
      } else if (m.viewMode === 'text') {
        bodyInner = `
          <div class="img-text-grid">
            <div class="img-text-pane"><div class="img-pane-title">识别原文</div>${esc(m.result?.fullSrc || '')}</div>
            <div class="img-text-pane"><div class="img-pane-title">译文</div>${esc(m.result?.fullDst || '')}</div>
          </div>
        `;
      } else {
        bodyInner = `
          <div class="img-stage-wrap">
            <div class="img-stage">
              <img src="${esc(m.displaySrc)}" alt="" />
              ${overlayBoxesHtml}
            </div>
          </div>
          ${
            m.viewMode === 'overlay' && !hasBoxes
              ? `<div class="img-text-pane" style="margin-top:12px"><div class="img-pane-title">译文</div>${esc(m.result?.fullDst || '')}</div>`
              : ''
          }
        `;
      }

      imgModalHtml = `
        <div class="img-backdrop" data-it-backdrop="1">
          <div class="img-modal">
            <div class="img-modal-hd">
              <span class="sel-brand">${ICON_IMAGE}<span>图片翻译 · ${esc(m.result?.providerLabel || prefs.providerLabel)}</span></span>
              <div class="seg-track" role="group" aria-label="图片视图模式">
                <button type="button" class="seg-btn ${m.viewMode === 'overlay' ? 'on' : ''}" data-it-act="img-view-overlay">覆盖译文</button>
                <button type="button" class="seg-btn ${m.viewMode === 'original' ? 'on' : ''}" data-it-act="img-view-original">原图</button>
                <button type="button" class="seg-btn ${m.viewMode === 'text' ? 'on' : ''}" data-it-act="img-view-text">对照文本</button>
              </div>
              <div style="display:flex;align-items:center;gap:6px">
                <select class="lang-sel" data-it-img-lang="1" aria-label="目标语言">${renderLangOptions(m.targetLang)}</select>
                ${
                  m.result?.fullDst
                    ? `<button type="button" class="seg-btn" style="height:24px" data-it-act="copy-img">${m.copied ? '已复制' : '复制译文'}</button>`
                    : ''
                }
                <button type="button" class="close-btn" data-it-act="close-img" aria-label="关闭">×</button>
              </div>
            </div>
            <div class="img-modal-body">${bodyInner}</div>
          </div>
        </div>
      `;
    }

    r.innerHTML = `<style>${OVERLAY_CSS}</style>${dockHtml}${badgeHtml}${chipHtml}${selHtml}${imgChipHtml}${imgModalHtml}`;

    const dockEl = r.querySelector('.dock');
    if (dockEl) {
      applyDockPosition(dockEl);
      attachDockDrag(dockEl);
    }

    r.querySelector('[data-it-backdrop="1"]')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) {
        imageModal = null;
        renderOverlay();
      }
    });

    r.querySelector('[data-it-sel-lang="1"]')?.addEventListener('change', (e) => {
      const nextLang = e.target.value;
      if (selectionCard?.src && nextLang) {
        void runSelectionTranslation(selectionCard.src, nextLang, {
          left: selectionCard.x,
          bottom: selectionCard.y - 10,
          top: selectionCard.y,
        });
      }
    });

    r.querySelector('[data-it-img-lang="1"]')?.addEventListener('change', (e) => {
      const nextLang = e.target.value;
      if (imageModal && nextLang) {
        void triggerImageTranslate(imageModal.imgEl, imageModal.srcUrl, nextLang);
      }
    });

    r.querySelectorAll('[data-it-act]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (Date.now() < suppressClickUntil) return;
        const act = btn.getAttribute('data-it-act');
        if (act === 'quick-translate') {
          if (pageState === 'active') {
            pillExpanded = true;
            renderOverlay();
          } else {
            startPageTranslation(prefs.displayMode || 'bilingual');
          }
        } else if (act === 'mode-bilingual') {
          startPageTranslation('bilingual');
        } else if (act === 'mode-replace') {
          startPageTranslation('replace');
        } else if (act === 'restore') {
          // 还原网页原文，同时保留当前悬浮条以便随时再次切换双语/替换
          restoreOriginalPage(true);
        } else if (act === 'toggle-collapse') {
          pillExpanded = !pillExpanded;
          if (!pillExpanded && pageState === 'active') {
            // 折叠为小悬浮球不取消当前页翻译状态；若仍希望小圆球显示，通过单独标记支持
          }
          renderOverlay();
        } else if (act === 'hide-dock') {
          // 无论当前处于原文还是翻译激活态，点击隐藏按钮都立即隐藏悬浮球
          dockHidden = true;
          renderOverlay();
        } else if (act === 'open-sel' && selectionChip) {
          void runSelectionTranslation(selectionChip.text, undefined, selectionChip.anchorRect);
        } else if (act === 'close-sel') {
          selectionCard = null;
          renderOverlay();
        } else if (act === 'copy-sel' && selectionCard?.dst) {
          navigator.clipboard?.writeText(selectionCard.dst).catch(() => {});
          selectionCard = { ...selectionCard, copied: true };
          renderOverlay();
        } else if (act === 'translate-hover-img' && hoverImgChip?.img) {
          void triggerImageTranslate(hoverImgChip.img);
        } else if (act === 'img-view-overlay' && imageModal) {
          imageModal = { ...imageModal, viewMode: 'overlay' };
          renderOverlay();
        } else if (act === 'img-view-original' && imageModal) {
          imageModal = { ...imageModal, viewMode: 'original' };
          renderOverlay();
        } else if (act === 'img-view-text' && imageModal) {
          imageModal = { ...imageModal, viewMode: 'text' };
          renderOverlay();
        } else if (act === 'copy-img' && imageModal?.result?.fullDst) {
          navigator.clipboard?.writeText(imageModal.result.fullDst).catch(() => {});
          imageModal = { ...imageModal, copied: true };
          renderOverlay();
        } else if (act === 'close-img') {
          imageModal = null;
          renderOverlay();
        }
      });
    });
  };

  // -------------------- 外部命令（Popup / 快捷键 / 右键菜单）与偏好同步 --------------------
  const handleCommand = (cmd) => {
    if (!cmd) return;
    if (cmd.action === 'bilingual') {
      startPageTranslation('bilingual');
    } else if (cmd.action === 'replace') {
      startPageTranslation('replace');
    } else if (cmd.action === 'restore') {
      dockHidden = false;
      restoreOriginalPage(true);
    } else if (cmd.action === 'toggle') {
      dockHidden = false;
      if (pageState === 'active') restoreOriginalPage(true);
      else startPageTranslation(prefs.displayMode || 'bilingual');
    } else if (cmd.action === 'selection') {
      void runSelectionTranslation(cmd.text);
    } else if (cmd.action === 'image') {
      void triggerImageTranslate(null, cmd.text);
    } else if (cmd.action === 'refresh-prefs') {
      void loadPrefs();
    }
  };

  window.__PEM_IMMERSIVE_TRANSLATE_CMD__ = handleCommand;
  window.__PEM_IMMERSIVE_TRANSLATE_REFRESH__ = () => void loadPrefs();

  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg?.type === 'pem:translate-cmd') {
        handleCommand(msg);
        sendResponse?.({ ok: true, state: pageState, mode: activeMode });
      } else if (msg?.type === 'pem:translate-status') {
        sendResponse?.({ ok: true, state: pageState, mode: activeMode });
      }
    });
  }

  if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.translatePublicPrefs?.newValue) {
        prefs = { ...DEFAULT_PREFS, ...changes.translatePublicPrefs.newValue };
        if (pageState === 'active' && activeMode === 'bilingual') {
          for (const el of trackedBlocks) {
            if (el.isConnected) applyBlockRender(el);
          }
        }
        renderOverlay();
      }
    });
  }

  const loadPrefs = async () => {
    try {
      const p = await send({ type: 'translate:prefs' });
      if (p) {
        prefs = { ...DEFAULT_PREFS, ...p };
        activeMode = prefs.displayMode || 'bilingual';
      }
    } catch {
      /* ignore */
    }
    loadDockPosition();
    renderOverlay();
  };

  void loadPrefs();
})();
