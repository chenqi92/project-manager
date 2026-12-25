// 沉浸式网页与输入框翻译内容脚本 (public/immersive-translate.js)
// 特性：
// 1. 网页双模式沉浸翻译：「原文下方双语对照 (bilingual)」与「直接替换原文 (replace)」无缝切换、一键无损还原
// 2. 输入框增强翻译：在任意 input / textarea / contenteditable 中连按 3 次空格（或按 Alt+T）直接把内容替换为对方语言（支持末尾 //en //ja //zh 指令）
// 3. 右侧边缘轻量悬浮胶囊 + 可选划词翻译浮卡（全部运行在 closed Shadow DOM 内，零污染宿主页面）
(() => {
  if (window.__PEM_IMMERSIVE_TRANSLATE__) {
    if (typeof window.__PEM_IMMERSIVE_TRANSLATE_REFRESH__ === 'function') {
      window.__PEM_IMMERSIVE_TRANSLATE_REFRESH__();
    }
    return;
  }
  // 跳过 JSON 响应树查看器接管的纯 JSON 页
  const ct = (typeof document !== 'undefined' && document.contentType || '').toLowerCase();
  if (/^(application|text)\/([a-z.+-]*\+)?json\b/.test(ct)) return;

  window.__PEM_IMMERSIVE_TRANSLATE__ = true;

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
    selectionTranslate: false,
    fallbackFreeWhenLocked: true,
    mutedOrigins: [],
  };

  let prefs = { ...DEFAULT_PREFS };
  let pageState = 'idle'; // 'idle' | 'active'
  let activeMode = 'bilingual'; // 'bilingual' | 'replace'
  let activeGeneration = 0;
  let pendingCount = 0;
  let doneCount = 0;
  let lastError = '';

  // Shadow UI 状态
  let host = null;
  let shadowRoot = null;
  let pillExpanded = false;
  let selectionCard = null; // { x, y, src, dst, loading, err }
  let inputBadge = null; // { rect, text, tone }
  let inputBadgeTimer = 0;

  // 段落状态存储：确保「双语 <-> 替换 <-> 原文」毫秒级无损切换，不丢失 DOM 事件绑定
  // state: { srcText, transText, origTextNodes: Array<{ node: Text, value: string }>, modeApplied: 'none'|'bilingual'|'replace', queuedGen: number }
  const blockStore = new WeakMap();
  const trackedBlocks = new Set();

  let intersectionObs = null;
  let mutationObs = null;
  let batchQueue = [];
  let batchFlushTimer = 0;
  let activeWorkers = 0;
  const MAX_CONCURRENT_BATCHES = 2;
  const MAX_BATCH_ITEMS = 10;
  const MAX_BATCH_CHARS = 2200;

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

  // -------------------- 语种快速识别与输入框目标语推导 --------------------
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

  // -------------------- 页面双语样式表（仅注入一条轻量 style 负责双语块排版） --------------------
  const ensureDocStyle = () => {
    if (document.getElementById('pem-it-doc-style')) return;
    const st = document.createElement('style');
    st.id = 'pem-it-doc-style';
    st.textContent = `
      .pem-it-bilingual {
        display: block;
        margin-top: 6px;
        margin-bottom: 2px;
        font-size: 0.96em;
        line-height: 1.65;
        font-weight: normal;
        word-break: break-word;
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

  // -------------------- 段落发现与过滤 --------------------
  const SKIP_ANCESTOR_SEL =
    'script, style, noscript, code, pre, kbd, samp, var, svg, math, canvas, textarea, input, select, option, button, [role="button"], [contenteditable="true"], [translate="no"], .notranslate, #pem-web-assist, #pem-immersive-translate, [data-pem-it-ignore="1"], [data-pem-it-trans="1"]';

  const BLOCK_CANDIDATE_SEL =
    'p, h1, h2, h3, h4, h5, h6, li, blockquote, figcaption, dd, dt, td, th, summary, div';

  const CHILD_BLOCK_TAG_RE =
    /^(P|DIV|UL|OL|LI|TABLE|THEAD|TBODY|TR|TD|TH|SECTION|ARTICLE|MAIN|ASIDE|HEADER|FOOTER|NAV|FORM|PRE|BLOCKQUOTE|H[1-6]|FIGURE|DL)$/i;

  const isVisibleElement = (el) => {
    if (!el || !el.isConnected) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) {
      return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 4 && r.height > 4;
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
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_SKIP;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let cur = walker.nextNode();
    while (cur) {
      out.push(cur);
      cur = walker.nextNode();
    }
    return out;
  };

  const isTranslatableText = (text) => {
    const s = text.replace(/\s+/g, ' ').trim();
    if (s.length < 2 || s.length > 4500) return false;
    if (/^https?:\/\/\S+$/i.test(s)) return false;
    // 至少含有 2 个字母或中日韩/西里尔/阿语等可读字符
    const meaningful = s.match(/[\p{L}\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/gu);
    if (!meaningful || meaningful.length < 2) return false;
    // 若该段落已明确与目标语言一致（例如目标 zh-CN，段落本身以中文为主），跳过不重复翻译
    const lang = detectLang(s);
    const tl = (prefs.targetLang || 'zh-CN').toLowerCase();
    if (lang !== 'unknown' && lang.toLowerCase() === tl) return false;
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

  const findEligibleBlocks = (rootNode = document.body) => {
    if (!rootNode || !rootNode.querySelectorAll) return [];
    const candidates = Array.from(rootNode.querySelectorAll(BLOCK_CANDIDATE_SEL));
    const list = [];
    for (const el of candidates) {
      if (el.closest(SKIP_ANCESTOR_SEL)) continue;
      if (!isVisibleElement(el)) continue;
      if (hasChildBlock(el)) continue;
      if (el.tagName === 'DIV') {
        // div 只接纳确实作为独立文本叶子节点的段落
        const directText = Array.from(el.childNodes)
          .filter((n) => n.nodeType === 3)
          .map((n) => n.nodeValue || '')
          .join('')
          .trim();
        if (directText.length < 6 && el.children.length > 3) continue;
      }
      const src = extractBlockSource(el);
      if (!isTranslatableText(src)) continue;
      list.push(el);
    }
    return list;
  };

  // -------------------- 段落渲染：下方双语 vs 直接替换原文 vs 无损还原 --------------------
  const removeBilingualChild = (el) => {
    for (const ch of Array.from(el.children)) {
      if (ch.getAttribute('data-pem-it-trans') === '1') ch.remove();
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

  const applyBlockRender = (el) => {
    const state = blockStore.get(el);
    if (!state || !state.transText || !el.isConnected) return;

    if (pageState !== 'active') {
      removeBilingualChild(el);
      restoreReplacedTextNodes(state);
      state.modeApplied = 'none';
      return;
    }

    if (activeMode === 'bilingual') {
      restoreReplacedTextNodes(state);
      ensureDocStyle();
      let badge = Array.from(el.children).find((c) => c.getAttribute('data-pem-it-trans') === '1');
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'pem-it-bilingual';
        badge.setAttribute('data-pem-it-trans', '1');
        el.appendChild(badge);
      }
      badge.setAttribute('data-style', prefs.bilingualStyle || 'quote');
      badge.textContent = state.transText;
      state.modeApplied = 'bilingual';
      return;
    }

    // activeMode === 'replace'：直接用译文替换原文，且保留原 Text 节点引用以便随时 100% 还原并保留 <a> 等点击事件
    removeBilingualChild(el);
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

  // -------------------- 视口懒加载与分批并发翻译队列 --------------------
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
        modeApplied: 'none',
        queuedGen: 0,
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
        }
      }
    } catch (e) {
      if (gen === activeGeneration) {
        lastError = e instanceof Error ? e.message : String(e);
      }
    } finally {
      if (gen === activeGeneration) {
        pendingCount = Math.max(0, pendingCount - chunk.length);
      }
      activeWorkers = Math.max(0, activeWorkers - 1);
      renderOverlay();
      if (batchQueue.length > 0 && pageState === 'active') {
        flushBatchQueue();
      }
    }
  };

  const startPageTranslation = (mode) => {
    activeMode = mode || prefs.displayMode || 'bilingual';
    lastError = '';

    // 如果已经处于激活态，仅切换显示模式（双语 <-> 替换）：对已译段落直接无网络重排！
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

    // 先把缓存过译文的段落瞬间渲染出来
    for (const el of trackedBlocks) {
      if (!el.isConnected) {
        trackedBlocks.delete(el);
        continue;
      }
      const st = blockStore.get(el);
      if (st?.transText) {
        applyBlockRender(el);
        doneCount++;
      }
    }

    setupObservers();
    scanAndObserveBlocks(document.body);
    renderOverlay();
  };

  const restoreOriginalPage = () => {
    pageState = 'idle';
    activeGeneration++;
    batchQueue = [];
    pendingCount = 0;
    lastError = '';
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
    // 兜底清理残留双语节点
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
              n.getAttribute?.('data-pem-it-trans') !== '1',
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
      // 当前视口及上下半屏立即入队，远处段落交给 IntersectionObserver 滚动懒翻译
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
      const trig = prefs.inputTrigger || 'both';
      if (trig === 'off') return;
      if (e.isComposing || e.keyCode === 229) return;

      const target = e.target;
      if (!isEligibleInputTarget(target)) {
        spaceCount = 0;
        return;
      }

      // Alt + T 快捷键立即翻译当前输入框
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

      // 连按 3 次空格触发输入框翻译替换
      if (trig === 'triple-space' || trig === 'both') {
        if (e.key === ' ' && !e.ctrlKey && !e.altKey && !e.metaKey) {
          const now = Date.now();
          // 忽略刚结束中文拼音选词后的极短连带空格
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

  // -------------------- 划词翻译 --------------------
  const triggerSelectionTranslate = async (explicitText, anchorRect) => {
    const text = (explicitText || window.getSelection()?.toString() || '').trim();
    if (!text || text.length > 2400) return;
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
    const x = Math.max(16, Math.min((window.innerWidth || 1200) - 360, (rect?.left ?? 120)));
    const y = Math.max(16, Math.min((window.innerHeight || 800) - 180, (rect?.bottom ?? 120) + 10));

    selectionCard = { x, y, src: text, dst: '', loading: true, err: '' };
    renderOverlay();
    try {
      const res = await send({
        type: 'translate:batch',
        texts: [text],
        targetLang: prefs.targetLang || 'zh-CN',
      });
      if (!selectionCard || selectionCard.src !== text) return;
      selectionCard = {
        ...selectionCard,
        dst: (res?.translations?.[0] || '').trim(),
        loading: false,
      };
    } catch (e) {
      if (!selectionCard || selectionCard.src !== text) return;
      selectionCard = {
        ...selectionCard,
        loading: false,
        err: e instanceof Error ? e.message : String(e),
      };
    }
    renderOverlay();
  };

  document.addEventListener('mouseup', (e) => {
    if (!prefs.selectionTranslate) return;
    if (host && (e.target === host || host.contains(e.target))) return;
    if (isEligibleInputTarget(e.target)) return;
    setTimeout(() => {
      const sel = window.getSelection();
      const txt = (sel?.toString() || '').trim();
      if (txt.length >= 2 && txt.length <= 800 && isTranslatableText(txt)) {
        const r = sel.rangeCount > 0 ? sel.getRangeAt(0).getBoundingClientRect() : null;
        if (r && r.width > 0) void triggerSelectionTranslate(txt, r);
      }
    }, 30);
  });

  // -------------------- Closed Shadow DOM 悬浮分段胶囊与浮卡 UI --------------------
  const ICON_LANG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="m5 8 6 6"/><path d="m4 14 6-6 2-3"/><path d="M2 5h12"/><path d="M7 2h1"/><path d="m22 22-5-10-5 10"/><path d="M14 18h6"/></svg>`;
  const ICON_BILINGUAL = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M4 6h16"/><path d="M4 11h11"/><path d="M7 16h13"/><path d="M7 20h9"/></svg>`;
  const ICON_REPLACE = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m17 3 4 4-4 4"/><path d="M3 11V9a2 2 0 0 1 2-2h16"/><path d="m7 21-4-4 4-4"/><path d="M21 13v2a2 2 0 0 1-2 2H3"/></svg>`;

  const OVERLAY_CSS = `
    :host {
      all: initial;
      --it-surface: rgba(255, 255, 255, 0.92);
      --it-border: rgba(15, 23, 42, 0.09);
      --it-shadow: 0 12px 32px -8px rgba(15, 23, 42, 0.16), 0 2px 6px -1px rgba(15, 23, 42, 0.06);
      --it-track: rgba(15, 23, 42, 0.055);
      --it-fg: #334155;
      --it-muted: #64748b;
      --it-hover: rgba(15, 23, 42, 0.05);
      --it-brand: #0d9488;
      --it-brand-soft: rgba(13, 148, 136, 0.12);
    }
    @media (prefers-color-scheme: dark) {
      :host {
        --it-surface: rgba(20, 25, 35, 0.9);
        --it-border: rgba(255, 255, 255, 0.11);
        --it-shadow: 0 16px 36px -8px rgba(0, 0, 0, 0.52), 0 2px 8px -1px rgba(0, 0, 0, 0.32);
        --it-track: rgba(255, 255, 255, 0.08);
        --it-fg: #e2e8f0;
        --it-muted: #94a3b8;
        --it-hover: rgba(255, 255, 255, 0.08);
        --it-brand: #14b8a6;
        --it-brand-soft: rgba(20, 184, 166, 0.18);
      }
    }
    .dock {
      position: fixed;
      right: 12px;
      top: 42%;
      z-index: 2147483645;
      font: 12px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
      user-select: none;
    }
    .dock.edge {
      right: 0;
    }
    /* 未翻译时的极简毛玻璃贴边胶囊（固定宽度零跳变，防止悬停展开时误触关闭） */
    .edge-tab {
      display: flex;
      align-items: center;
      height: 34px;
      padding: 0 10px 0 7px;
      border-radius: 11px 0 0 11px;
      background: var(--it-surface);
      backdrop-filter: blur(14px) saturate(160%);
      -webkit-backdrop-filter: blur(14px) saturate(160%);
      border: 1px solid var(--it-border);
      border-right: none;
      box-shadow: var(--it-shadow);
      opacity: 0.9;
      transition: opacity .16s ease, box-shadow .16s ease, border-color .16s ease;
    }
    .edge-tab:hover {
      opacity: 1;
      border-color: rgba(13, 148, 136, 0.35);
    }
    .edge-trigger {
      all: unset;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      height: 100%;
      color: var(--it-fg);
      font-size: 11.5px;
      font-weight: 650;
      letter-spacing: 0.01em;
    }
    .edge-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 22px;
      height: 22px;
      border-radius: 7px;
      background: var(--it-brand-soft);
      color: var(--it-brand);
    }
    .close-btn {
      all: unset;
      cursor: pointer;
      width: 20px;
      height: 20px;
      display: grid;
      place-items: center;
      border-radius: 6px;
      color: var(--it-muted);
      font-size: 13px;
      transition: background .12s, color .12s;
    }
    .close-btn:hover {
      background: var(--it-hover);
      color: var(--it-fg);
    }

    /* 激活态：精致毛玻璃三态分段控制器 */
    .bar {
      display: flex;
      align-items: center;
      gap: 7px;
      padding: 4px 5px 4px 7px;
      border-radius: 12px;
      background: var(--it-surface);
      backdrop-filter: blur(16px) saturate(160%);
      -webkit-backdrop-filter: blur(16px) saturate(160%);
      border: 1px solid var(--it-border);
      box-shadow: var(--it-shadow);
    }
    .brand-mark {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 22px;
      height: 22px;
      border-radius: 7px;
      background: var(--it-brand-soft);
      color: var(--it-brand);
      position: relative;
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
    .stat {
      font-size: 10.5px;
      font-weight: 600;
      color: var(--it-brand);
      padding: 0 3px;
      font-variant-numeric: tabular-nums;
    }
    .err {
      max-width: 150px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 10.5px;
      color: #e11d48;
      padding: 0 3px;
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
    .sel-card {
      position: fixed;
      z-index: 2147483646;
      width: 330px;
      max-width: calc(100vw - 32px);
      border-radius: 13px;
      background: var(--it-surface);
      backdrop-filter: blur(16px) saturate(160%);
      -webkit-backdrop-filter: blur(16px) saturate(160%);
      border: 1px solid var(--it-border);
      color: var(--it-fg);
      padding: 11px 13px;
      font: 12.5px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      box-shadow: var(--it-shadow);
    }
    .sel-hd {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 6px;
      font-size: 11px;
      font-weight: 700;
      color: var(--it-brand);
    }
    .sel-body {
      max-height: 180px;
      overflow: auto;
      white-space: pre-wrap;
      word-break: break-word;
    }
  `;

  const ensureShadow = () => {
    if (shadowRoot && host?.isConnected) return shadowRoot;
    host = document.createElement('div');
    host.id = 'pem-immersive-translate';
    shadowRoot = host.attachShadow({ mode: 'closed' });
    for (const evt of ['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'keydown']) {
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

  const renderOverlay = () => {
    const showDock =
      pageState === 'active' || (prefs.enabled && prefs.floatingBall && !isOriginMuted());
    if (!showDock && !selectionCard && !inputBadge) {
      destroyShadow();
      return;
    }
    const r = ensureShadow();
    let dockHtml = '';
    if (showDock) {
      if (pageState === 'active' || pillExpanded) {
        dockHtml = `
          <div class="dock">
            <div class="bar">
              <span class="brand-mark ${pendingCount > 0 ? 'busy' : ''}" title="翻译渠道：${esc(prefs.providerLabel)}">${ICON_LANG}</span>
              <div class="seg-track" role="group" aria-label="翻译显示模式">
                <button class="seg-btn ${pageState !== 'active' ? 'on' : ''}" data-it-act="restore" title="还原网页原文">原文</button>
                <button class="seg-btn ${pageState === 'active' && activeMode === 'bilingual' ? 'on' : ''}" data-it-act="mode-bilingual" title="在原文下方显示双语对照">${ICON_BILINGUAL}<span>双语</span></button>
                <button class="seg-btn ${pageState === 'active' && activeMode === 'replace' ? 'on' : ''}" data-it-act="mode-replace" title="直接用译文替换原文">${ICON_REPLACE}<span>替换</span></button>
              </div>
              ${
                pendingCount > 0
                  ? `<span class="stat">${doneCount}/${doneCount + pendingCount}</span>`
                  : ''
              }
              ${lastError ? `<span class="err" title="${esc(lastError)}">${esc(lastError)}</span>` : ''}
              <button class="close-btn" data-it-act="mute-origin" title="在此网站隐藏悬浮栏">×</button>
            </div>
          </div>
        `;
      } else {
        dockHtml = `
          <div class="dock edge">
            <div class="edge-tab">
              <button class="edge-trigger" data-it-act="quick-translate" title="沉浸式翻译本页 (${esc(prefs.providerLabel)})">
                <span class="edge-icon">${ICON_LANG}</span>
                <span>翻译</span>
              </button>
            </div>
          </div>
        `;
      }
    }

    const badgeHtml = inputBadge
      ? `<div class="in-badge ${inputBadge.tone === 'err' ? 'err' : ''}" style="top:${inputBadge.top}px;left:${inputBadge.left}px">${esc(inputBadge.text)}</div>`
      : '';

    const selHtml = selectionCard
      ? `<div class="sel-card" style="left:${selectionCard.x}px;top:${selectionCard.y}px">
          <div class="sel-hd">
            <span>译文 · ${esc(prefs.providerLabel)}</span>
            <div style="display:flex;gap:4px;align-items:center">
              ${
                selectionCard.dst
                  ? `<button class="seg-btn" style="height:20px;padding:0 7px" data-it-act="copy-sel">复制</button>`
                  : ''
              }
              <button class="close-btn" data-it-act="close-sel">×</button>
            </div>
          </div>
          <div class="sel-body">${
            selectionCard.loading
              ? '正在翻译…'
              : selectionCard.err
                ? `<span style="color:#e11d48">${esc(selectionCard.err)}</span>`
                : esc(selectionCard.dst)
          }</div>
        </div>`
      : '';

    r.innerHTML = `<style>${OVERLAY_CSS}</style>${dockHtml}${badgeHtml}${selHtml}`;

    r.querySelectorAll('[data-it-act]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const act = btn.getAttribute('data-it-act');
        if (act === 'quick-translate') {
          startPageTranslation(prefs.displayMode || 'bilingual');
        } else if (act === 'mode-bilingual') {
          startPageTranslation('bilingual');
        } else if (act === 'mode-replace') {
          startPageTranslation('replace');
        } else if (act === 'restore') {
          pillExpanded = false;
          restoreOriginalPage();
        } else if (act === 'collapse') {
          pillExpanded = false;
          renderOverlay();
        } else if (act === 'mute-origin') {
          prefs.mutedOrigins = [...(prefs.mutedOrigins || []), location.origin];
          void send({ type: 'translate:muteOrigin', muted: true }).catch(() => {});
          renderOverlay();
        } else if (act === 'close-sel') {
          selectionCard = null;
          renderOverlay();
        } else if (act === 'copy-sel' && selectionCard?.dst) {
          navigator.clipboard?.writeText(selectionCard.dst).catch(() => {});
          selectionCard = null;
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
      restoreOriginalPage();
    } else if (cmd.action === 'toggle') {
      if (pageState === 'active') restoreOriginalPage();
      else startPageTranslation(prefs.displayMode || 'bilingual');
    } else if (cmd.action === 'selection') {
      void triggerSelectionTranslate(cmd.text);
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
    renderOverlay();
  };

  void loadPrefs();
})();
