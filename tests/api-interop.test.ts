import { describe, expect, it, vi } from 'vitest';
import {
  buildProjectBundleFromSwagger,
  exportPostmanCollection,
  exportPostmanEnvironment,
  fetchSwaggerFromUrl,
  importPostmanCollection,
  importPostmanEnvironment,
  looksLikeSwaggerDocPage,
  parseAnyApiImport,
  parseCurlCommand,
  toCurlCommand,
} from '@/lib/api-interop';
import {
  buildFinalUrl,
  buildVariableMap,
  executeApiRequest,
  extractPathParamKeys,
  interpolateVariables,
  resolveEffectiveAuth,
  runResponseExtractions,
} from '@/lib/api-runner';
import { countCollectionRequests, flattenCollectionRequests } from '@/lib/api-types';

describe('Postman Collection & Environment 导入与导出', () => {
  it('完整导入并往返导出 Postman Collection v2.1（含目录嵌套、Auth、Query/Path、多类型 Body 与集合变量）', () => {
    const postmanDoc = {
      info: {
        _postman_id: 'col-1',
        name: '用户与订单服务',
        description: '核心微服务集合',
        schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
      },
      auth: {
        type: 'bearer',
        bearer: [{ key: 'token', value: '{{token}}', type: 'string' }],
      },
      variable: [
        { key: 'baseUrl', value: 'https://api.shop.example.com' },
        { key: 'token', value: 'init-jwt' },
      ],
      item: [
        {
          name: '用户模块',
          item: [
            {
              name: '获取用户详情',
              request: {
                method: 'GET',
                header: [{ key: 'X-Trace', value: 'trace-1' }],
                url: {
                  raw: '{{baseUrl}}/users/:userId?include=roles',
                  host: ['{{baseUrl}}'],
                  path: ['users', ':userId'],
                  query: [
                    { key: 'include', value: 'roles' },
                    { key: 'debug', value: '1', disabled: true },
                  ],
                  variable: [{ key: 'userId', value: '42', description: '用户 ID' }],
                },
              },
            },
            {
              name: '创建用户',
              request: {
                method: 'POST',
                header: [{ key: 'Content-Type', value: 'application/json' }],
                body: {
                  mode: 'raw',
                  raw: '{"username":"chenqi","role":"admin"}',
                  options: { raw: { language: 'json' } },
                },
                url: '{{baseUrl}}/users',
              },
            },
          ],
        },
      ],
    };

    const col = importPostmanCollection(postmanDoc);
    expect(col.name).toBe('用户与订单服务');
    expect(col.auth).toEqual({ type: 'bearer', token: '{{token}}' });
    expect(col.variables).toHaveLength(2);
    expect(countCollectionRequests(col.items)).toBe(2);

    const flat = flattenCollectionRequests(col);
    const getReq = flat[0]!.request;
    expect(getReq.method).toBe('GET');
    expect(getReq.pathParams[0]).toMatchObject({ key: 'userId', value: '42' });
    expect(getReq.queryParams).toHaveLength(2);
    expect(getReq.queryParams[1]?.enabled).toBe(false);

    const postReq = flat[1]!.request;
    expect(postReq.body.mode).toBe('json');
    expect(postReq.body.raw).toContain('"chenqi"');

    // 导出回 Postman v2.1 并二次导入不丢失语义
    const exported = exportPostmanCollection(col);
    const reimported = importPostmanCollection(exported);
    expect(reimported.name).toBe('用户与订单服务');
    expect(countCollectionRequests(reimported.items)).toBe(2);
    expect(reimported.auth).toEqual({ type: 'bearer', token: '{{token}}' });
  });

  it('导入并导出 Postman Environment', () => {
    const rawEnv = {
      name: '生产环境',
      values: [
        { key: 'baseUrl', value: 'https://prod.example.com', enabled: true },
        { key: 'legacyKey', value: 'off', enabled: false },
      ],
      _postman_variable_scope: 'environment',
    };

    const env = importPostmanEnvironment(rawEnv);
    expect(env.name).toBe('生产环境');
    expect(env.variables).toHaveLength(2);
    expect(env.variables[1]?.enabled).toBe(false);

    const exported = exportPostmanEnvironment(env);
    expect(exported._postman_variable_scope).toBe('environment');
    const roundTrip = importPostmanEnvironment(exported);
    expect(roundTrip.variables.map((v) => v.key)).toEqual(['baseUrl', 'legacyKey']);
  });
});

describe('Swagger 2.0 / OpenAPI 3.x (JSON & YAML) 解析与智能 URL 探测建项', () => {
  it('解析 OpenAPI 3.0 YAML 文档，自动解引用 $ref、生成 JSON 示例、按 tag 分组并提取 Bearer 认证', () => {
    const yamlSpec = `
openapi: 3.0.3
info:
  title: 智慧守水监管平台
  description: 监管核心接口
servers:
  - url: http://192.168.1.50:8080/api
components:
  securitySchemes:
    bearerAuth:
      type: http
      scheme: bearer
  schemas:
    PatrolCreateReq:
      type: object
      properties:
        stationName:
          type: string
          example: 丹江口监测站
        level:
          type: integer
          default: 2
        urgent:
          type: boolean
paths:
  /patrols/{patrolId}:
    get:
      tags:
        - 巡查管理
      summary: 查询巡查记录
      parameters:
        - name: patrolId
          in: path
          required: true
          schema:
            type: string
            example: p-1001
        - name: detail
          in: query
          required: true
          schema:
            type: boolean
            default: true
  /patrols:
    post:
      tags:
        - 巡查管理
      summary: 新增巡查记录
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: '#/components/schemas/PatrolCreateReq'
`;

    const parsed = parseAnyApiImport(yamlSpec);
    expect(parsed.kind).toBe('openapi');
    if (parsed.kind !== 'openapi') return;

    expect(parsed.title).toBe('智慧守水监管平台');
    expect(parsed.baseUrl).toBe('http://192.168.1.50:8080/api');
    expect(parsed.collection.auth).toEqual({ type: 'bearer', token: '{{token}}' });
    expect(countCollectionRequests(parsed.collection.items)).toBe(2);

    const flat = flattenCollectionRequests(parsed.collection);
    expect(flat[0]!.folderPath[0]?.name).toBe('巡查管理');
    expect(flat[0]!.request.pathParams[0]).toMatchObject({ key: 'patrolId', value: 'p-1001' });

    const createReq = flat[1]!.request;
    expect(createReq.method).toBe('POST');
    expect(createReq.body.mode).toBe('json');
    expect(JSON.parse(createReq.body.raw!)).toEqual({
      stationName: '丹江口监测站',
      level: 2,
      urgent: false,
    });

    // 一键创建项目套件
    const bundle = buildProjectBundleFromSwagger({
      swagger: {
        title: parsed.title,
        baseUrl: parsed.baseUrl!,
        collection: parsed.collection,
        environment: parsed.environment,
      },
      sourceUrl: 'http://192.168.1.50:8080/api/doc.html',
    });
    expect(bundle.project.name).toBe('智慧守水监管平台');
    expect(bundle.project.environments[0]?.kind).toBe('dev');
    expect(bundle.project.environments[0]?.links.map((l) => l.name)).toEqual([
      'API 服务地址',
      'Swagger 接口文档',
    ]);
    expect(bundle.collection.projectId).toBe(bundle.project.id);
    expect(bundle.environment?.projectId).toBe(bundle.project.id);
  });

  it('给 Knife4j /doc.html 或多分组 /swagger-resources 链接时能自动探测并聚合全部接口分组', async () => {
    const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u === 'http://192.168.10.20:9000/prod-api/doc.html') {
        return new Response('<!DOCTYPE html><html><head><title>Knife4j</title></head></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (u === 'http://192.168.10.20:9000/prod-api/swagger-resources') {
        return new Response(
          JSON.stringify([
            { name: '系统模块', url: '/v2/api-docs?group=sys' },
            { name: '设备模块', url: '/v2/api-docs?group=dev' },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (u === 'http://192.168.10.20:9000/v2/api-docs?group=sys') {
        return new Response(
          JSON.stringify({
            swagger: '2.0',
            info: { title: '物联网后台' },
            basePath: '/prod-api',
            paths: { '/sys/login': { post: { summary: '系统登录' } } },
          }),
          { status: 200 },
        );
      }
      if (u === 'http://192.168.10.20:9000/v2/api-docs?group=dev') {
        return new Response(
          JSON.stringify({
            swagger: '2.0',
            info: { title: '物联网后台' },
            basePath: '/prod-api',
            paths: { '/device/list': { get: { summary: '设备列表' } } },
          }),
          { status: 200 },
        );
      }
      return new Response('Not Found', { status: 404 });
    }) as unknown as typeof fetch;

    const res = await fetchSwaggerFromUrl('http://192.168.10.20:9000/prod-api/doc.html', {
      skipPermissionCheck: true,
      fetchImpl: fakeFetch,
    });

    expect(res.groupCount).toBe(2);
    expect(res.baseUrl).toBe('http://192.168.10.20:9000/prod-api');
    expect(countCollectionRequests(res.collection.items)).toBe(2);
    expect(res.collection.items.map((n) => n.name)).toEqual(['系统模块', '设备模块']);
  });

  it('准确识别浏览器当前打开的 Swagger UI / Knife4j / OpenAPI 页面', () => {
    expect(looksLikeSwaggerDocPage('http://192.168.1.8:8080/doc.html')).toBe(true);
    expect(looksLikeSwaggerDocPage('https://api.test.com/swagger-ui/index.html')).toBe(true);
    expect(looksLikeSwaggerDocPage('https://api.test.com/v3/api-docs')).toBe(true);
    expect(looksLikeSwaggerDocPage('https://shop.example.com/orders', '订单管理')).toBe(false);
  });
});

describe('cURL 互转、变量插值与响应后置提取', () => {
  it('解析多行 cURL 命令并还原 Method / Auth / Headers / JSON Body', () => {
    const cmd = `curl -X POST 'https://api.example.com/v1/login?client=web' \\
      -H 'Authorization: Bearer my-secret-jwt' \\
      -H 'Content-Type: application/json' \\
      --data-raw '{"username":"admin","password":"123"}'`;

    const req = parseCurlCommand(cmd);
    expect(req.method).toBe('POST');
    expect(req.auth).toEqual({ type: 'bearer', token: 'my-secret-jwt' });
    expect(req.queryParams[0]).toMatchObject({ key: 'client', value: 'web' });
    expect(req.body.mode).toBe('json');
    expect(JSON.parse(req.body.raw!)).toEqual({ username: 'admin', password: '123' });

    const outCurl = toCurlCommand(req);
    expect(outCurl).toContain("curl -X POST 'https://api.example.com/v1/login?client=web'");
    expect(outCurl).toContain('Authorization: Bearer my-secret-jwt');
  });

  it('支持 {{变量}} 嵌套替换、路径变量替换与响应 JSON 自动提取变量', async () => {
    const vars = buildVariableMap({
      globals: [{ id: '1', key: 'host', value: 'https://gw.example.com', enabled: true }],
      extra: { baseUrl: '{{host}}/api', token: 'jwt-999' },
    });
    expect(interpolateVariables('{{baseUrl}}/items', vars)).toBe('https://gw.example.com/api/items');
    expect(extractPathParamKeys('{{baseUrl}}/users/{userId}/posts/:postId?page=1')).toEqual([
      'userId',
      'postId',
    ]);

    const req = parseCurlCommand("curl 'https://gw.example.com/api/users/{id}'");
    req.url = '{{baseUrl}}/users/{id}';
    req.pathParams = [{ id: 'p1', key: 'id', value: '88', enabled: true }];
    req.auth = { type: 'bearer', token: '{{token}}' };
    req.extractions = [
      {
        id: 'ex1',
        source: 'body',
        path: 'data.access_token',
        variable: 'token',
        target: 'env',
        enabled: true,
      },
    ];

    const effective = resolveEffectiveAuth(req);
    expect(buildFinalUrl(req, vars, effective)).toBe('https://gw.example.com/api/users/88');

    const extracted = runResponseExtractions(
      req.extractions,
      JSON.stringify({ code: 0, data: { access_token: 'next-jwt-token' } }),
      [['x-request-id', 'req-1']],
    );
    expect(extracted).toEqual([{ variable: 'token', value: 'next-jwt-token', target: 'env' }]);

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ code: 0, data: { access_token: 'live-token' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ) as unknown as typeof fetch;
    try {
      const snap = await executeApiRequest({
        request: req,
        vars,
        effectiveAuth: effective,
        skipPermissionCheck: true,
      });
      expect(snap.status).toBe(200);
      expect(snap.extractedVars).toEqual([
        { variable: 'token', value: 'live-token', target: 'env' },
      ]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
