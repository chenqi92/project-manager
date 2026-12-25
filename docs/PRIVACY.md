# 隐私政策 / Privacy Policy

**生效日期：2026-12-25**

> 上架时请把本文件发布到一个**公开、无登录墙、HTTPS** 的地址（如 GitHub Pages / Cloudflare Pages），并把该 URL 填入 Chrome 开发者后台的 Privacy 标签页。下文据实填写，请勿与实际行为不一致。

「项目环境管家」是一个**本地优先、端到端加密**的凭据管理 Chrome 扩展。

## 1. 我们收集哪些数据

- 你创建的**凭据与管理数据**：工作区、项目、链接地址、环境标签、用户名、密码、备注、补充字段、项目说明文档、待办、可选的接口调试集合（API Workbench）以及可选的翻译服务商配置。
- 应用**设置 / 偏好**（如自动锁定时长、首页看板布局、同步配置）。
- 我们**不收集**浏览历史、分析/遥测、IP 日志，也**没有任何数据被发送到开发者的服务器**——开发者不运营任何服务器，不接收任何用户数据。

## 2. 数据如何被使用

仅用于在你自己的设备上**存储、填充、管理你的凭据**，无其它用途。

## 3. 存储与加密

- 所有保险箱数据在写入磁盘前先在**本地加密**：AES-256-GCM，密钥由你的**主密码**经 Argon2id / PBKDF2 派生。主密码与派生密钥**永不离开你的设备**。
- 静态数据存于本地扩展存储（`chrome.storage.local`），明文凭据仅在保险箱解锁期间短暂存在于内存。

## 4. 可选的自托管同步

- 同步**默认关闭**，需手动开启。开启后，扩展只会把**已加密的保险箱（密文）**上传到**你自己配置并运营**的同步服务器。
- 所有同步流量走 HTTPS/TLS。服务器只存密文，**运营者无法解密**你的数据，对你的凭据与主密码零知识。
- 你可随时关闭同步并删除远端副本。

## 5. 可选的第三方天气服务

- 首页的天气卡片**默认关闭**。仅当你在设置中显式开启并填写城市后，扩展才会把**城市名**发送给第三方天气服务 `open-meteo.com`，用于获取该城市天气。
- 该请求**不包含**你的任何凭据或主密码，城市名不与你的身份关联、不被我们存储。不开启该卡片就不会有任何此类请求。

## 6. 可选的接口调试工作台（API Workbench）与文档导入

- 接口调试工作台仅在你主动点击发送请求或导入 Swagger / OpenAPI URL 时触发网络请求。
- 请求仅发往**你自己填写或选择的接口地址 / 文档地址**，扩展不会将请求内容、接口鉴权信息或响应体转发给开发者服务器。
- 保存的接口集合、环境变量与鉴权配置与其他保险箱数据一同在本地端到端加密存储。

## 7. 可选的沉浸式网页与输入框翻译

- 网页沉浸式翻译与输入框翻译**默认仅在你主动触发**（点击悬浮切换条、弹窗按钮或输入框快捷触发）时执行。
- 仅当前待翻译文本片段会被发送到**你自己选定的翻译渠道**（如免费翻译接口或你自行配置的第三方 AI / 翻译 API 服务商），请求不包含你的保险箱凭据或主密码。
- 你配置的翻译服务商 API Key 与自定义端点信息在本地保险箱中端到端加密存储，若启用自托管同步则仅以密文形式同步至你自己的同步服务器；开发者不接收任何翻译内容或 API Key。

## 8. 数据共享与披露

我们**不出售、不共享、不向任何第三方转移**你的数据。无广告、无数据经纪、无分析合作方。**共享：无。**

## 9. 数据保留

数据在本地持续保存，直到你删除或卸载扩展。开启同步时，密文在你的服务器上保留，直到你在那里删除。卸载将清除本地数据。

## 10. 你的权利与控制

你可在扩展内随时**查看、编辑、导出、删除**全部数据，无需向我们提出请求。

## 11. 政策变更

任何实质性变更都会更新本页的「生效日期」。

## 12. 联系方式

如有疑问或数据相关请求，请联系：`contact@yzs.ai`。

---

## Limited Use 声明（请同时放在主页/本页）

> The use of information received from Google APIs will adhere to the Chrome Web Store User Data Policy, including the Limited Use requirements. All credential data is end-to-end encrypted on the user's device, is used solely to provide the extension's password-management function, is never sold or transferred to third parties, is never used for advertising, and is never read by the developer (the developer operates no servers; where optional sync is enabled, the operator stores only ciphertext).
