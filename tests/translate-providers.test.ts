import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearTranslateCache,
  detectTextLang,
  md5Hex,
  resolveInputTranslationPlan,
  TRANSLATE_PROVIDERS,
  translateTexts,
} from '@/lib/translate-providers';

describe('沉浸式翻译多渠道引擎 (translate-providers)', () => {
  beforeEach(() => {
    clearTranslateCache();
  });

  it('内置覆盖免费、传统开放平台与 14 家 AI 服务商共 22 个渠道预设', () => {
    const free = TRANSLATE_PROVIDERS.filter((p) => p.category === 'free');
    const ai = TRANSLATE_PROVIDERS.filter((p) => p.category === 'ai');
    const api = TRANSLATE_PROVIDERS.filter((p) => p.category === 'api');

    expect(free.map((p) => p.id)).toEqual(
      expect.arrayContaining(['google-free', 'microsoft-free', 'mymemory-free', 'deeplx']),
    );
    expect(ai.map((p) => p.id)).toEqual(
      expect.arrayContaining([
        'deepseek',
        'openai',
        'gemini',
        'anthropic',
        'qwen',
        'zhipu',
        'kimi',
        'doubao',
        'siliconflow',
        'openrouter',
        'groq',
        'xai',
        'ollama',
        'custom-openai',
      ]),
    );
    expect(api.map((p) => p.id)).toEqual(
      expect.arrayContaining(['baidu', 'youdao', 'deepl', 'niutrans']),
    );
  });

  it('内置零依赖 UTF-8 MD5 满足百度翻译官方签名向量与中文 UTF-8 签名', () => {
    // 百度翻译开放平台官方文档示例：appid=2015063000000001, q=apple, salt=1435660288, key=12345678
    expect(md5Hex('2015063000000001apple143566028812345678')).toBe(
      'f89f9594663708c1605f3d736d01d2d4',
    );
    expect(md5Hex('')).toBe('d41d8cd98f00b204e9800998ecf8427e');
    expect(md5Hex('你好世界')).toBe('65396ee4aad0b4f17aacd1c6112ee364');
  });

  it('智能判断输入框语种方向并支持末尾 //lang 显式指令', () => {
    expect(detectTextLang('这是一段中文接口说明')).toBe('zh-CN');
    expect(detectTextLang('Immersive translation works seamlessly')).toBe('en');
    expect(detectTextLang('これは日本語のテストです')).toBe('ja');

    // 母语输入 -> 自动译为对方语言 en
    expect(resolveInputTranslationPlan('请帮我排查超时问题   ', 'zh-CN', 'en')).toEqual({
      cleanText: '请帮我排查超时问题',
      targetLang: 'en',
    });

    // 外语输入 -> 自动译回母语 zh-CN
    expect(resolveInputTranslationPlan('How to reset the token?  ', 'zh-CN', 'en')).toEqual({
      cleanText: 'How to reset the token?',
      targetLang: 'zh-CN',
    });

    // 显式 //ja 指令覆盖目标语种并剥离指令后缀
    expect(resolveInputTranslationPlan('早上好，今天发布新版本 //ja  ', 'zh-CN', 'en')).toEqual({
      cleanText: '早上好，今天发布新版本',
      targetLang: 'ja',
    });
  });

  it('支持 OpenAI 兼容 AI 服务商批量 JSON 对齐解析与 LRU 缓存命中', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: '```json\n["第一段译文", "第二段译文"]\n```',
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    ) as unknown as typeof fetch;

    const settings = {
      provider: 'deepseek' as const,
      targetLang: 'zh-CN',
      providers: {
        deepseek: { apiKey: 'sk-test-ds', model: 'deepseek-chat' },
      },
    };

    const first = await translateTexts(
      {
        texts: ['First paragraph', 'Second paragraph'],
        fetchImpl: mockFetch,
      },
      settings,
    );
    expect(first.provider).toBe('deepseek');
    expect(first.translations).toEqual(['第一段译文', '第二段译文']);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // 二次翻译相同段落直接命中内存缓存，不再发网络请求
    const second = await translateTexts(
      {
        texts: ['First paragraph', 'Second paragraph'],
        fetchImpl: mockFetch,
      },
      settings,
    );
    expect(second.translations).toEqual(['第一段译文', '第二段译文']);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('支持 Anthropic Claude 与 Google Gemini 原生协议及百度翻译 API', async () => {
    const claudeFetch = vi.fn(async (_url, init) => {
      const hdrs = init?.headers as Record<string, string>;
      expect(hdrs['x-api-key']).toBe('sk-ant-123');
      expect(hdrs['anthropic-version']).toBe('2023-06-01');
      return new Response(
        JSON.stringify({ content: [{ type: 'text', text: '来自 Claude 的译文' }] }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const cRes = await translateTexts(
      {
        texts: ['Hello Claude'],
        overrideProvider: 'anthropic',
        overrideCredential: { apiKey: 'sk-ant-123' },
        fetchImpl: claudeFetch,
      },
      {},
    );
    expect(cRes.translations).toEqual(['来自 Claude 的译文']);

    const geminiFetch = vi.fn(async (url) => {
      expect(String(url)).toContain(':generateContent?key=AIza-test');
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: '来自 Gemini 的译文' }] } }],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const gRes = await translateTexts(
      {
        texts: ['Hello Gemini'],
        overrideProvider: 'gemini',
        overrideCredential: { apiKey: 'AIza-test' },
        fetchImpl: geminiFetch,
      },
      {},
    );
    expect(gRes.translations).toEqual(['来自 Gemini 的译文']);

    const baiduFetch = vi.fn(async (_url, init) => {
      const params = new URLSearchParams(String(init?.body));
      expect(params.get('appid')).toBe('20260001');
      expect(params.get('to')).toBe('zh');
      expect(params.get('sign')).toHaveLength(32);
      return new Response(
        JSON.stringify({
          trans_result: [
            { src: 'Line A', dst: '百度译文A' },
            { src: 'Line B', dst: '百度译文B' },
          ],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const bRes = await translateTexts(
      {
        texts: ['Line A', 'Line B'],
        overrideProvider: 'baidu',
        overrideCredential: { appId: '20260001', apiKey: 'secret-key' },
        fetchImpl: baiduFetch,
      },
      {},
    );
    expect(bRes.translations).toEqual(['百度译文A', '百度译文B']);
  });

  it('金库锁定时若当前渠道需加密密钥，自动优雅回退到免费 Google 翻译', async () => {
    const googleFetch = vi.fn(async (url) => {
      expect(String(url)).toContain('translate.googleapis.com');
      return new Response(JSON.stringify([[['免费回退译文', 'Locked test']]]), { status: 200 });
    }) as unknown as typeof fetch;

    const res = await translateTexts(
      {
        texts: ['Locked test'],
        vaultLocked: true,
        fetchImpl: googleFetch,
      },
      {
        provider: 'openai',
        fallbackFreeWhenLocked: true,
      },
    );
    expect(res.provider).toBe('google-free');
    expect(res.translations).toEqual(['免费回退译文']);
  });
});
