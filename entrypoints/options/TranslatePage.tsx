import { useEffect, useRef, useState } from 'react';
import { browser } from 'wxt/browser';
import { ArrowLeftRight, Check, Eye, EyeOff, Loader2, Play, Rows2, Trash2 } from 'lucide-react';
import {
  Banner,
  Button,
  Input,
  Segmented,
  SettingsCard,
  SettingsRow,
  Toggle,
  cx,
} from '@/components/ui';
import { api } from '@/lib/messaging';
import {
  getProviderMeta,
  normalizeTranslateSettings,
  TRANSLATE_LANGUAGES,
  TRANSLATE_PROVIDERS,
  type TranslateBilingualStyle,
  type TranslateDisplayMode,
  type TranslateInputTrigger,
  type TranslateProviderCategory,
  type TranslateProviderCredential,
  type TranslateProviderId,
} from '@/lib/translate-providers';
import type { VaultData } from '@/lib/types';
import { produce } from '@/lib/vault-ops';

const STYLE_OPTIONS: Array<{
  id: TranslateBilingualStyle;
  label: string;
  previewClass: string;
}> = [
  {
    id: 'quote',
    label: '左竖线',
    previewClass: 'border-l-[2.5px] border-brand-500 pl-2 text-gray-700',
  },
  {
    id: 'plain',
    label: '清爽直排',
    previewClass: 'text-gray-600',
  },
  {
    id: 'tint',
    label: '柔和底纹',
    previewClass: 'rounded-md bg-brand-50/80 px-2 py-1 text-gray-800',
  },
  {
    id: 'blur',
    label: '防剧透模糊',
    previewClass: 'border-l-2 border-dashed border-brand-400 pl-2 blur-[2px] hover:blur-none transition',
  },
];

function hostOf(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

export function TranslatePage({
  data,
  onSave,
}: {
  data: VaultData;
  onSave: (next: VaultData) => Promise<void>;
}) {
  const tr = normalizeTranslateSettings(data.settings.translate);
  const activeMeta = getProviderMeta(tr.provider);

  const [cat, setCat] = useState<TranslateProviderCategory>(activeMeta.category);
  const [showSecret, setShowSecret] = useState(false);
  const [showPrompt, setShowPrompt] = useState(false);
  const [permBusy, setPermBusy] = useState(false);
  const [permErr, setPermErr] = useState('');

  // 本地乐观状态 + 防抖落库，避免快速输入 API Key / Base URL 时异步加密落盘覆盖相邻字符
  const [localProviders, setLocalProviders] = useState<
    Partial<Record<TranslateProviderId, TranslateProviderCredential>>
  >(() => tr.providers);
  const dataRef = useRef(data);
  dataRef.current = data;
  const localProvidersRef = useRef(localProviders);
  localProvidersRef.current = localProviders;
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 渠道连通性实测状态
  const [sampleText, setSampleText] = useState(
    'End-to-end encrypted credentials and immersive bilingual reading in one workspace.',
  );
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    text: string;
    timeMs?: number;
  } | null>(null);

  const flushPendingCredSave = async () => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
      await onSave(
        produce(dataRef.current, (d) => {
          const nextTr = d.settings.translate ?? (d.settings.translate = {});
          nextTr.providers = localProvidersRef.current;
        }),
      );
    }
  };

  useEffect(() => {
    return () => {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
        void onSave(
          produce(dataRef.current, (d) => {
            const nextTr = d.settings.translate ?? (d.settings.translate = {});
            nextTr.providers = localProvidersRef.current;
          }),
        );
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const updateTranslate = async (
    mutator: (draft: NonNullable<VaultData['settings']['translate']>) => void,
  ) => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    await onSave(
      produce(dataRef.current, (d) => {
        const nextTr = d.settings.translate ?? (d.settings.translate = {});
        nextTr.providers = localProvidersRef.current;
        mutator(nextTr);
      }),
    );
  };

  const toggleGlobalEnable = async (next: boolean) => {
    setPermErr('');
    if (!next) {
      await updateTranslate((t) => void (t.enabled = false));
      return;
    }
    setPermBusy(true);
    try {
      const hasAll = await browser.permissions
        .contains({ origins: ['https://*/*', 'http://*/*'] })
        .catch(() => false);
      const granted =
        hasAll ||
        (await browser.permissions.request({ origins: ['https://*/*', 'http://*/*'] }));
      if (!granted) {
        setPermErr('未授予网页访问权限；仍可通过右上角扩展弹窗或右键菜单按单页触发翻译。');
        return;
      }
      await updateTranslate((t) => void (t.enabled = true));
    } catch (e) {
      setPermErr(e instanceof Error ? e.message : String(e));
    } finally {
      setPermBusy(false);
    }
  };

  const selectProvider = async (id: TranslateProviderId) => {
    setTestResult(null);
    const meta = getProviderMeta(id);
    setCat(meta.category);
    await updateTranslate((t) => {
      t.provider = id;
    });
  };

  const activeCred: TranslateProviderCredential = localProviders[tr.provider] ?? {};

  const patchActiveCred = (patch: Partial<TranslateProviderCredential>) => {
    const nextMap = {
      ...localProvidersRef.current,
      [tr.provider]: { ...(localProvidersRef.current[tr.provider] ?? {}), ...patch },
    };
    localProvidersRef.current = nextMap;
    setLocalProviders(nextMap);
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      void onSave(
        produce(dataRef.current, (d) => {
          const nextTr = d.settings.translate ?? (d.settings.translate = {});
          nextTr.providers = localProvidersRef.current;
        }),
      );
    }, 180);
  };

  const runLiveTest = async () => {
    if (!sampleText.trim() || testing) return;
    setTesting(true);
    setTestResult(null);
    try {
      await flushPendingCredSave();
      const res = await api.translateTest({
        text: sampleText.trim(),
        targetLang: tr.targetLang,
        provider: tr.provider,
        credential: localProvidersRef.current[tr.provider] ?? {},
      });
      setTestResult({ ok: true, text: res.translation, timeMs: res.timeMs });
    } catch (e) {
      setTestResult({
        ok: false,
        text: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setTesting(false);
    }
  };

  const providersInCat = TRANSLATE_PROVIDERS.filter((p) => p.category === cat);

  const isProviderConfigured = (id: TranslateProviderId): boolean => {
    const m = getProviderMeta(id);
    if (!m.needsKey) return true;
    const c = localProviders[id];
    if (m.needsAppId) return Boolean(c?.appId?.trim() && c?.apiKey?.trim());
    return Boolean(c?.apiKey?.trim());
  };

  return (
    <div className="flex-1 overflow-auto p-6">
      <div className="grid grid-cols-1 items-start gap-[18px] lg:grid-cols-[1fr_1.15fr]">
        {/* 左栏：网页展示模式 + 输入框互译 */}
        <div className="flex flex-col gap-[18px]">
          <SettingsCard title="网页沉浸式翻译">
            <SettingsRow title="全局网页启用" first>
              <Toggle
                checked={tr.enabled}
                disabled={permBusy}
                onChange={(v) => void toggleGlobalEnable(v)}
              />
            </SettingsRow>
            {permErr && (
              <div className="pb-3">
                <Banner tone="error">{permErr}</Banner>
              </div>
            )}

            <SettingsRow title="译文展示方式">
              <Segmented
                value={tr.displayMode}
                onChange={(v) =>
                  void updateTranslate((t) => void (t.displayMode = v as TranslateDisplayMode))
                }
                options={[
                  {
                    value: 'bilingual',
                    label: (
                      <>
                        <Rows2 size={13} /> 原文下方双语
                      </>
                    ),
                  },
                  {
                    value: 'replace',
                    label: (
                      <>
                        <ArrowLeftRight size={13} /> 直接替换原文
                      </>
                    ),
                  },
                ]}
              />
            </SettingsRow>

            {tr.displayMode === 'bilingual' && (
              <div className="border-t border-gray-100 py-3.5">
                <div className="grid grid-cols-2 gap-2">
                  {STYLE_OPTIONS.map((st) => {
                    const active = tr.bilingualStyle === st.id;
                    return (
                      <button
                        key={st.id}
                        type="button"
                        onClick={() =>
                          void updateTranslate((t) => void (t.bilingualStyle = st.id))
                        }
                        className={cx(
                          'rounded-xl border p-2.5 text-left transition',
                          active
                            ? 'border-brand-500 bg-brand-50/40 ring-1 ring-brand-400'
                            : 'border-gray-200 bg-surface hover:border-gray-300',
                        )}
                      >
                        <div className="mb-1 flex items-center justify-between text-[11px] font-bold text-gray-800">
                          <span>{st.label}</span>
                          {active && <Check size={13} className="text-brand-600" />}
                        </div>
                        <div className="text-[11px] text-gray-400">Original paragraph.</div>
                        <div className={cx('mt-1 text-[11px]', st.previewClass)}>
                          原文下方的双语译文预览。
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <SettingsRow title="网页目标语言">
              <select
                value={tr.targetLang}
                onChange={(e) => void updateTranslate((t) => void (t.targetLang = e.target.value))}
                className="h-[34px] rounded-[9px] border border-gray-200 bg-surface px-3 text-[12.5px] font-semibold text-gray-800 outline-none focus:border-brand-500"
              >
                {TRANSLATE_LANGUAGES.map((l) => (
                  <option key={l.code} value={l.code}>
                    {l.label}
                  </option>
                ))}
              </select>
            </SettingsRow>

            <SettingsRow title="右侧悬浮胶囊">
              <Toggle
                checked={tr.floatingBall}
                onChange={(v) => void updateTranslate((t) => void (t.floatingBall = v))}
              />
            </SettingsRow>

            <SettingsRow title="鼠标划词即译">
              <Toggle
                checked={tr.selectionTranslate}
                onChange={(v) => void updateTranslate((t) => void (t.selectionTranslate = v))}
              />
            </SettingsRow>

            <SettingsRow title="图片悬浮翻译按钮">
              <Toggle
                checked={tr.imageTranslate}
                onChange={(v) => void updateTranslate((t) => void (t.imageTranslate = v))}
              />
            </SettingsRow>

            {tr.mutedOrigins.length > 0 && (
              <SettingsRow title="已隐藏胶囊的网站">
                <div className="flex max-w-[260px] flex-wrap justify-end gap-1.5">
                  {tr.mutedOrigins.map((origin) => (
                    <span
                      key={origin}
                      className="flex items-center gap-1 rounded-lg bg-gray-100 py-1 pl-2 pr-1 text-[11.5px] text-gray-700"
                    >
                      <span className="max-w-[170px] truncate">{hostOf(origin)}</span>
                      <button
                        type="button"
                        onClick={() =>
                          void updateTranslate((t) => {
                            t.mutedOrigins = (t.mutedOrigins ?? []).filter((o) => o !== origin);
                          })
                        }
                        className="rounded p-0.5 text-gray-400 hover:text-rose-600"
                      >
                        <Trash2 size={12} />
                      </button>
                    </span>
                  ))}
                </div>
              </SettingsRow>
            )}
          </SettingsCard>

          <SettingsCard title="输入框替换为对方语言">
            <SettingsRow title="触发手势" first>
              <Segmented
                value={tr.inputTrigger}
                onChange={(v) =>
                  void updateTranslate((t) => void (t.inputTrigger = v as TranslateInputTrigger))
                }
                options={[
                  { value: 'both', label: '3次空格 / Alt+T' },
                  { value: 'triple-space', label: '3次空格' },
                  { value: 'alt-t', label: 'Alt+T' },
                  { value: 'off', label: '关闭' },
                ]}
              />
            </SettingsRow>

            <SettingsRow title="双向互译语种">
              <div className="flex items-center gap-1.5">
                <select
                  value={tr.nativeLang}
                  onChange={(e) =>
                    void updateTranslate((t) => void (t.nativeLang = e.target.value))
                  }
                  className="h-[34px] rounded-[9px] border border-gray-200 bg-surface px-2.5 text-[12px] font-semibold text-gray-800 outline-none focus:border-brand-500"
                >
                  {TRANSLATE_LANGUAGES.map((l) => (
                    <option key={l.code} value={l.code}>
                      {l.label}
                    </option>
                  ))}
                </select>
                <ArrowLeftRight size={14} className="shrink-0 text-gray-400" />
                <select
                  value={tr.foreignLang}
                  onChange={(e) =>
                    void updateTranslate((t) => void (t.foreignLang = e.target.value))
                  }
                  className="h-[34px] rounded-[9px] border border-gray-200 bg-surface px-2.5 text-[12px] font-semibold text-gray-800 outline-none focus:border-brand-500"
                >
                  {TRANSLATE_LANGUAGES.map((l) => (
                    <option key={l.code} value={l.code}>
                      {l.label}
                    </option>
                  ))}
                </select>
              </div>
            </SettingsRow>
          </SettingsCard>
        </div>

        {/* 右栏：20 种翻译渠道配置 + 实时连通性测试 */}
        <div className="flex flex-col gap-[18px]">
          <SettingsCard title={`翻译渠道 · 当前：${activeMeta.name}`}>
            <div className="border-t border-gray-100 py-3.5">
              <Segmented
                value={cat}
                onChange={setCat}
                className="mb-3 w-full"
                options={[
                  { value: 'free', label: '免费免配 (4)' },
                  { value: 'ai', label: 'AI 服务商 (14)' },
                  { value: 'api', label: '翻译平台 API (4)' },
                ]}
              />

              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {providersInCat.map((p) => {
                  const selected = tr.provider === p.id;
                  const ready = isProviderConfigured(p.id);
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => void selectProvider(p.id)}
                      className={cx(
                        'flex items-center justify-between gap-1.5 rounded-xl border px-3 py-2 text-left text-xs font-semibold transition',
                        selected
                          ? 'border-brand-500 bg-brand-50/70 text-prid ring-1 ring-brand-400'
                          : 'border-gray-200 bg-surface text-gray-700 hover:border-gray-300 hover:bg-gray-50',
                      )}
                    >
                      <span className="truncate">{p.shortName}</span>
                      <span
                        className={cx(
                          'h-2 w-2 shrink-0 rounded-full',
                          selected
                            ? 'bg-brand-600'
                            : ready
                              ? 'bg-emerald-400'
                              : 'bg-gray-200',
                        )}
                      />
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 当前渠道参数表单 */}
            {(activeMeta.needsAppId ||
              activeMeta.needsKey ||
              activeMeta.defaultBase ||
              activeMeta.category === 'ai') && (
              <div className="space-y-3 border-t border-gray-100 py-3.5">
                {activeMeta.needsAppId && (
                  <Input
                    value={activeCred.appId ?? ''}
                    onChange={(e) => void patchActiveCred({ appId: e.target.value })}
                    placeholder={activeMeta.appIdPlaceholder || 'APP ID'}
                    className="font-mono text-xs"
                  />
                )}

                {(activeMeta.needsKey || activeMeta.id === 'deeplx' || activeMeta.id === 'ollama') && (
                  <div className="relative">
                    <Input
                      type={showSecret ? 'text' : 'password'}
                      value={activeCred.apiKey ?? ''}
                      onChange={(e) => void patchActiveCred({ apiKey: e.target.value })}
                      placeholder={activeMeta.keyPlaceholder || 'API Key'}
                      className="pr-9 font-mono text-xs"
                    />
                    <button
                      type="button"
                      onClick={() => setShowSecret((s) => !s)}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-700"
                    >
                      {showSecret ? <EyeOff size={15} /> : <Eye size={15} />}
                    </button>
                  </div>
                )}

                {(activeMeta.defaultBase || activeMeta.basePlaceholder) && (
                  <Input
                    value={activeCred.apiBase ?? ''}
                    onChange={(e) => void patchActiveCred({ apiBase: e.target.value })}
                    placeholder={
                      activeMeta.basePlaceholder ||
                      `接口地址（默认 ${activeMeta.defaultBase}）`
                    }
                    className="font-mono text-xs"
                  />
                )}

                {activeMeta.category === 'ai' && (
                  <div className="space-y-2">
                    <Input
                      value={activeCred.model ?? ''}
                      onChange={(e) => void patchActiveCred({ model: e.target.value })}
                      placeholder={`模型名称（默认 ${activeMeta.defaultModel || 'gpt-4o-mini'}）`}
                      className="font-mono text-xs"
                    />
                    {activeMeta.models && activeMeta.models.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {activeMeta.models.map((m) => {
                          const currentModel = activeCred.model || activeMeta.defaultModel;
                          return (
                            <button
                              key={m}
                              type="button"
                              onClick={() => void patchActiveCred({ model: m })}
                              className={cx(
                                'rounded-full border px-2.5 py-0.5 font-mono text-[11px] transition',
                                currentModel === m
                                  ? 'border-brand-400 bg-brand-50 font-bold text-prid'
                                  : 'border-gray-200 bg-gray-50 text-gray-600 hover:border-gray-300',
                              )}
                            >
                              {m}
                            </button>
                          );
                        })}
                      </div>
                    )}

                    <div>
                      <button
                        type="button"
                        onClick={() => setShowPrompt((s) => !s)}
                        className="text-xs font-semibold text-brand-600 hover:underline"
                      >
                        {showPrompt ? '收起自定义系统提示词' : '+ 自定义翻译提示词'}
                      </button>
                      {showPrompt && (
                        <textarea
                          rows={3}
                          value={activeCred.systemPrompt ?? ''}
                          onChange={(e) => void patchActiveCred({ systemPrompt: e.target.value })}
                          placeholder="留空使用内置专业双语翻译提示词"
                          className="mt-1.5 w-full rounded-xl border border-gray-200 bg-gray-50 p-2.5 text-xs outline-none focus:border-brand-500 focus:bg-surface"
                        />
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}

            <SettingsRow title="金库锁定时自动回退免费 Google 翻译">
              <Toggle
                checked={tr.fallbackFreeWhenLocked}
                onChange={(v) => void updateTranslate((t) => void (t.fallbackFreeWhenLocked = v))}
              />
            </SettingsRow>
          </SettingsCard>

          <SettingsCard title="渠道连通性实测">
            <div className="space-y-3 border-t border-gray-100 py-3.5">
              <div className="flex gap-2">
                <Input
                  value={sampleText}
                  onChange={(e) => setSampleText(e.target.value)}
                  placeholder="输入一段测试文本"
                  className="text-xs"
                />
                <Button
                  className="shrink-0 whitespace-nowrap"
                  disabled={testing || !sampleText.trim()}
                  onClick={() => void runLiveTest()}
                >
                  {testing ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
                  测试翻译
                </Button>
              </div>

              {testResult && (
                <div
                  className={cx(
                    'rounded-xl border px-3.5 py-2.5 text-xs leading-relaxed',
                    testResult.ok
                      ? 'border-emerald-200 bg-emerald-50/70 text-emerald-950'
                      : 'border-rose-200 bg-rose-50 text-rose-800',
                  )}
                >
                  {testResult.ok && (
                    <div className="mb-1 flex items-center justify-between font-mono text-[10.5px] text-emerald-700">
                      <span>{activeMeta.name}</span>
                      <span>{testResult.timeMs} ms</span>
                    </div>
                  )}
                  <div className="font-medium">{testResult.text}</div>
                </div>
              )}
            </div>
          </SettingsCard>
        </div>
      </div>
    </div>
  );
}
