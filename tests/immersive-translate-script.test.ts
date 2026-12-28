// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const script = readFileSync(resolve(process.cwd(), 'public/immersive-translate.js'), 'utf8');

let sentMessages: any[] = [];
let capturedShadow: ShadowRoot | null = null;
const mockDict: Record<string, string> = {
  'Welcome to the Developer Console': '欢迎来到开发者控制台',
  'Read the Quick Start Guide': '阅读快速入门指南',
  '请帮我检查这个接口': 'Please help me check this API',
  'How do I rotate keys?': '我该如何轮换密钥？',
  'Fix animation lag': '修复动画延迟',
  'Step one outside list': '列表外的第一步说明',
  'Sub step detail': '子步骤详情',
  'Alpha Beta Gamma Delta Epsilon': '阿尔法贝塔伽马德尔塔',
};

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  const origAttachShadow = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init: ShadowRootInit) {
    const sr = origAttachShadow.call(this, init);
    if ((this as HTMLElement).id === 'pem-immersive-translate') {
      capturedShadow = sr;
    }
    return sr;
  };

  Element.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const hidden =
      this.style.display === 'none' || this.hidden || this.style.visibility === 'hidden';
    const w = hidden ? 0 : 320;
    const h = hidden ? 0 : 32;
    return {
      width: w,
      height: h,
      top: 40,
      left: 20,
      right: 20 + w,
      bottom: 40 + h,
      x: 20,
      y: 40,
      toJSON() {},
    } as DOMRect;
  };

  const chromeMock = {
    runtime: {
      lastError: null,
      onMessage: { addListener: vi.fn() },
      sendMessage: vi.fn((msg: any, cb?: (res: unknown) => void) => {
        sentMessages.push(msg);
        if (msg.type === 'translate:prefs') {
          cb?.({
            ok: true,
            data: {
              enabled: false,
              provider: 'deepseek',
              providerLabel: 'DeepSeek',
              providerIsFree: false,
              displayMode: 'bilingual',
              bilingualStyle: 'quote',
              targetLang: 'zh-CN',
              nativeLang: 'zh-CN',
              foreignLang: 'en',
              inputTrigger: 'both',
              floatingBall: true,
              selectionTranslate: true,
              imageTranslate: true,
              fallbackFreeWhenLocked: true,
              mutedOrigins: [],
            },
          });
          return;
        }
        if (msg.type === 'translate:batch') {
          const translations = (msg.texts as string[]).map(
            (t) => mockDict[t] ?? `[${msg.targetLang}] ${t}`,
          );
          cb?.({ ok: true, data: { translations, provider: 'deepseek' } });
          return;
        }
        if (msg.type === 'translate:image') {
          cb?.({
            ok: true,
            data: {
              regions: [{ src: 'Error Code 500', dst: '错误码 500', box: { x: 0.1, y: 0.2, w: 0.5, h: 0.1 } }],
              fullSrc: 'Error Code 500',
              fullDst: '错误码 500',
              provider: 'google-free',
              providerLabel: 'Google',
              engine: 'ocr+translate',
            },
          });
          return;
        }
        cb?.({ ok: true, data: null });
      }),
    },
    storage: {
      onChanged: { addListener: vi.fn() },
      local: { get: vi.fn(), set: vi.fn() },
    },
  };
  Object.defineProperty(window, 'chrome', { value: chromeMock, configurable: true });
  window.eval(script);
  await wait(30);
});

beforeEach(() => {
  (window as any).__PEM_IMMERSIVE_TRANSLATE_CMD__?.({ action: 'restore' });
  sentMessages = [];
  document.body.innerHTML = '';
});

describe('immersive-translate.js 网页双模式翻译与输入框互译', () => {
  it('支持「原文下方双语」<->「直接替换原文」无损零流量切换与「还原原文」，并自动跳过代码块和同语种段落', async () => {
    document.body.innerHTML = `
      <main>
        <h1 id="title">Welcome to the Developer Console</h1>
        <p id="link-p"><a id="guide-link" href="#guide">Read the Quick Start Guide</a></p>
        <p id="zh-p">这段已经是纯中文说明，不应被重复翻译。</p>
        <pre><code id="code-block">const apiKey = "do_not_translate_code";</code></pre>
      </main>
    `;

    let linkClicked = 0;
    document.getElementById('guide-link')!.addEventListener('click', (e) => {
      e.preventDefault();
      linkClicked++;
    });

    // 1. 启动「原文下方双语」模式
    (window as any).__PEM_IMMERSIVE_TRANSLATE_CMD__({ action: 'bilingual' });
    await wait(120);

    const titleEl = document.getElementById('title')!;
    expect(titleEl.textContent).toContain('Welcome to the Developer Console');
    expect(titleEl.querySelector('.pem-it-bilingual')?.textContent).toBe('欢迎来到开发者控制台');
    // 纯中文段落与代码块不被翻译
    expect(document.getElementById('zh-p')!.querySelector('.pem-it-bilingual')).toBeNull();
    expect(document.getElementById('code-block')!.textContent).toBe(
      'const apiKey = "do_not_translate_code";',
    );

    const batchCallsAfterBilingual = sentMessages.filter((m) => m.type === 'translate:batch').length;
    expect(batchCallsAfterBilingual).toBe(1);

    // 2. 切换为「直接替换原文」模式：零重复网络请求，原文被直接替换，且 <a> 点击事件完好无损！
    (window as any).__PEM_IMMERSIVE_TRANSLATE_CMD__({ action: 'replace' });
    await wait(30);

    expect(sentMessages.filter((m) => m.type === 'translate:batch').length).toBe(1);
    expect(titleEl.querySelector('.pem-it-bilingual')).toBeNull();
    expect(titleEl.textContent).toBe('欢迎来到开发者控制台');

    const guideLink = document.getElementById('guide-link')!;
    expect(guideLink.textContent).toBe('阅读快速入门指南');
    guideLink.click();
    expect(linkClicked).toBe(1);

    // 3. 一键「还原原文」：100% 恢复英文原貌
    (window as any).__PEM_IMMERSIVE_TRANSLATE_CMD__({ action: 'restore' });
    await wait(20);
    expect(titleEl.textContent).toBe('Welcome to the Developer Console');
    expect(guideLink.textContent).toBe('Read the Quick Start Guide');
  });

  it('输入框连按 3 次空格或按 Alt+T 直接将内容替换为对方语言，且严禁触碰密码框', async () => {
    document.body.innerHTML = `
      <div>
        <textarea id="chat-box"></textarea>
        <input id="en-input" type="text" />
        <input id="pw-input" type="password" value="SecretPass123" />
      </div>
    `;

    const chatBox = document.getElementById('chat-box') as HTMLTextAreaElement;
    let inputEvents = 0;
    chatBox.addEventListener('input', () => inputEvents++);
    chatBox.value = '请帮我检查这个接口  ';
    chatBox.focus();

    // 连按 3 次空格触发中 -> 英原地替换
    for (let i = 0; i < 3; i++) {
      chatBox.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }));
    }
    await wait(60);
    expect(chatBox.value).toBe('Please help me check this API');
    expect(inputEvents).toBeGreaterThan(0);

    // 在英文输入框按 Alt + T 触发英 -> 中反向原地替换
    const enInput = document.getElementById('en-input') as HTMLInputElement;
    enInput.value = 'How do I rotate keys?';
    enInput.focus();
    enInput.dispatchEvent(
      new KeyboardEvent('keydown', { key: 't', code: 'KeyT', altKey: true, bubbles: true }),
    );
    await wait(60);
    expect(enInput.value).toBe('我该如何轮换密钥？');

    // 在密码框连按 3 次空格或 Alt + T 绝不触发任何翻译请求！
    sentMessages = [];
    const pwInput = document.getElementById('pw-input') as HTMLInputElement;
    pwInput.focus();
    for (let i = 0; i < 3; i++) {
      pwInput.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }));
    }
    pwInput.dispatchEvent(
      new KeyboardEvent('keydown', { key: 't', code: 'KeyT', altKey: true, bubbles: true }),
    );
    await wait(50);
    expect(sentMessages.filter((m) => m.type === 'translate:batch')).toHaveLength(0);
    expect(pwInput.value).toBe('SecretPass123');
  });

  it('排除 tool-tip / sr-only / 顶栏 nav 避免样式错乱，且混合容器与多行内子标签 div 不漏译', async () => {
    document.body.innerHTML = `
      <header class="AppHeader">
        <nav><p id="nav-text">Issues Pull Requests</p></nav>
        <div id="toolbar-row" style="display:flex">
          <button>K</button>
          <tool-tip>Command palette (control k)</tool-tip>
        </div>
      </header>
      <main>
        <h1 id="gh-title" style="display:flex">
          <bdi id="gh-bdi">Fix animation lag</bdi>
          <span id="gh-num">#726</span>
          <button>Edit</button>
          <tool-tip>Edit issue title</tool-tip>
          <span class="sr-only">Hidden screen reader text</span>
        </h1>
        <ul>
          <li id="mixed-li">
            Step one outside list
            <ul><li id="sub-li">Sub step detail</li></ul>
          </li>
        </ul>
        <div id="inline-rich-div">
          <span>Alpha</span> <a href="#">Beta</a> <strong>Gamma</strong> <em>Delta</em> <span>Epsilon</span>
        </div>
      </main>
    `;

    (window as any).__PEM_IMMERSIVE_TRANSLATE_CMD__({ action: 'bilingual' });
    await wait(120);

    // 1. 顶栏 nav 与 tool-tip / sr-only 绝不被采集或翻译
    const allTextsSent = sentMessages
      .filter((m) => m.type === 'translate:batch')
      .flatMap((m) => m.texts as string[]);
    expect(allTextsSent.join(' | ')).not.toContain('Command palette');
    expect(allTextsSent.join(' | ')).not.toContain('Edit issue title');
    expect(allTextsSent.join(' | ')).not.toContain('Hidden screen reader text');
    expect(allTextsSent.join(' | ')).not.toContain('Issues Pull Requests');

    // 2. flex 标题行的双语译文挂载到主文本子容器 <bdi> 内（而非直接作为 flex 兄弟）
    const bdi = document.getElementById('gh-bdi')!;
    expect(bdi.querySelector('.pem-it-bilingual')?.textContent).toBe('修复动画延迟');
    // 切换替换模式时保留 #726 独立编号不变
    (window as any).__PEM_IMMERSIVE_TRANSLATE_CMD__({ action: 'replace' });
    await wait(30);
    expect(document.getElementById('gh-num')!.textContent).toBe('#726');
    expect(bdi.textContent).toContain('修复动画延迟');

    // 3. 混合容器 <li> 外的裸文本与 5 个行内子标签的 <div> 均被准确翻译（不漏译）
    expect(document.getElementById('mixed-li')!.textContent).toContain('列表外的第一步说明');
    expect(document.getElementById('sub-li')!.textContent).toContain('子步骤详情');
    expect(document.getElementById('inline-rich-div')!.textContent).toContain('阿尔法贝塔伽马德尔塔');
  });

  it('悬浮球点击「原文」不会消失、点击 × 立即隐藏，且支持划词浮卡与图片翻译面板', async () => {
    document.body.innerHTML = `
      <main>
        <p id="p1">Welcome to the Developer Console</p>
        <img id="demo-img" src="https://example.com/demo.png" />
      </main>
    `;

    // 1. 激活双语翻译：即使全局 enabled=false，胶囊出现
    (window as any).__PEM_IMMERSIVE_TRANSLATE_CMD__({ action: 'bilingual' });
    await wait(100);
    expect(capturedShadow?.querySelector('.dock')).not.toBeNull();

    // 2. 点击「原文」：网页还原，但悬浮栏绝不消失且「原文」高亮
    (capturedShadow?.querySelector('[data-it-act="restore"]') as HTMLButtonElement).click();
    await wait(20);
    expect(document.getElementById('p1')!.querySelector('.pem-it-bilingual')).toBeNull();
    expect(capturedShadow?.querySelector('.dock')).not.toBeNull();
    expect(capturedShadow?.querySelector('[data-it-act="restore"]')?.classList.contains('on')).toBe(
      true,
    );

    // 3. 再次激活双语后点击隐藏按钮 ×：无论是否激活态，立即隐藏悬浮栏
    (capturedShadow?.querySelector('[data-it-act="mode-bilingual"]') as HTMLButtonElement).click();
    await wait(50);
    expect(capturedShadow?.querySelector('.dock')).not.toBeNull();
    (capturedShadow?.querySelector('[data-it-act="hide-dock"]') as HTMLButtonElement).click();
    await wait(20);
    expect(capturedShadow?.querySelector('.dock')).toBeNull();

    // 4. 触发划词独立翻译浮卡与图片翻译面板
    (window as any).__PEM_IMMERSIVE_TRANSLATE_CMD__({
      action: 'selection',
      text: 'How do I rotate keys?',
    });
    await wait(60);
    expect(capturedShadow?.querySelector('.sel-card')?.textContent).toContain('我该如何轮换密钥？');
    expect(capturedShadow?.querySelector('[data-it-sel-lang="1"]')).not.toBeNull();

    (window as any).__PEM_IMMERSIVE_TRANSLATE_CMD__({
      action: 'image',
      text: 'https://example.com/demo.png',
    });
    await wait(60);
    expect(capturedShadow?.querySelector('.img-modal')).not.toBeNull();
    expect(capturedShadow?.querySelector('.img-box')?.textContent).toBe('错误码 500');
  });
});
