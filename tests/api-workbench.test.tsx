// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import React from 'react';

vi.mock('wxt/browser', () => ({
  browser: {
    tabs: { create: vi.fn(async () => {}) },
    storage: {
      local: {
        get: vi.fn(async () => ({})),
        set: vi.fn(async () => {}),
        remove: vi.fn(async () => {}),
      },
    },
    permissions: { contains: vi.fn(async () => true), request: vi.fn(async () => true) },
  },
}));

const g = globalThis as Record<string, unknown>;
g.IS_REACT_ACT_ENVIRONMENT = true;

import { DialogProvider } from '@/components/Dialog';
import { ApiWorkbench } from '@/entrypoints/options/ApiWorkbench';
import { emptyVaultData } from '@/lib/vault-core';
import type { VaultData } from '@/lib/types';

function mount(ui: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(ui);
  });
  return {
    container,
    cleanup: () =>
      act(() => {
        root.unmount();
        container.remove();
      }),
  };
}

function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

describe('ApiWorkbench 类 Postman 工作台渲染与交互', () => {
  it('在 URL 输入框直接粘贴 cURL 命令时自动解析为请求方法、地址与 JSON 请求体', () => {
    const data: VaultData = emptyVaultData();
    const { container, cleanup } = mount(
      <DialogProvider>
        <ApiWorkbench
          data={data}
          onUpdate={vi.fn(async () => {})}
          onCopy={vi.fn()}
          networkEnabled={true}
          onEnableNetwork={vi.fn()}
        />
      </DialogProvider>,
    );

    const urlInput = container.querySelector<HTMLInputElement>(
      'input[placeholder*="粘贴 curl 命令"]',
    );
    expect(urlInput).toBeTruthy();

    typeInto(
      urlInput!,
      `curl -X POST 'https://api.demo.com/orders' -H 'Content-Type: application/json' -d '{"amount":99}'`,
    );

    expect(urlInput!.value).toBe('https://api.demo.com/orders');
    expect(container.textContent).toContain('POST');

    const bodyTab = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.startsWith('Body'),
    );
    act(() => {
      bodyTab?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const textarea = container.querySelector('textarea');
    expect(textarea?.value).toContain('"amount":99');

    cleanup();
  });

  it('通过 Swagger 链接一键新建项目并导入接口集合', async () => {
    let state: VaultData = emptyVaultData();
    const onUpdate = vi.fn(async (recipe: (d: VaultData) => void) => {
      const next = structuredClone(state);
      recipe(next);
      state = next;
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          openapi: '3.0.1',
          info: { title: '订单中心服务' },
          servers: [{ url: 'http://192.168.3.10:8080' }],
          paths: {
            '/orders': {
              get: { tags: ['订单'], summary: '订单列表' },
              post: { tags: ['订单'], summary: '创建订单' },
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    ) as unknown as typeof fetch;

    const { cleanup } = mount(
      <DialogProvider>
        <ApiWorkbench
          data={state}
          onUpdate={onUpdate}
          onCopy={vi.fn()}
          networkEnabled={true}
          onEnableNetwork={vi.fn()}
          initialImportModal={{
            source: 'url',
            target: 'new-project',
            swaggerUrl: 'http://192.168.3.10:8080/v3/api-docs',
          }}
        />
      </DialogProvider>,
    );

    try {
      const confirmBtn = [...document.querySelectorAll('button')]
        .filter((b) => b.textContent?.trim() === '新建项目并导入')
        .at(-1);
      expect(confirmBtn).toBeTruthy();

      await act(async () => {
        confirmBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 30));
      });

      expect(state.projects).toHaveLength(1);
      expect(state.projects[0]?.name).toBe('订单中心服务');
      expect(state.apiCollections).toHaveLength(1);
      expect(state.apiCollections?.[0]?.projectId).toBe(state.projects[0]?.id);
      expect(state.apiEnvironments?.[0]?.variables[0]).toMatchObject({
        key: 'baseUrl',
        value: 'http://192.168.3.10:8080',
      });
    } finally {
      globalThis.fetch = origFetch;
      cleanup();
    }
  });
});
