# R2 Drive

[English](README.en.md) · [部署与回滚](docs/DEPLOYMENT.md) · [角色与权限](docs/PERMISSIONS.md) · [MIT](LICENSE) · [♡ 赞助项目](docs/SPONSOR.md)

面向个人、家庭和小团队的自托管图片与视频网盘。浏览器直接向私有 Cloudflare R2 存储桶上传原件和缩略图，应用服务器负责登录、权限、文件目录和短期签名，不中转网盘上传流量。

![R2 Drive 桌面端：文件夹和示例图片](docs/images/desktop.png)

<details>
<summary>查看手机端布局</summary>

<img src="docs/images/mobile.png" width="320" alt="手机浏览器模拟视口，使用本地演示数据">

</details>

## 能做什么

- **整理相册**：批量分片上传、图片和视频预览、目录搜索、移动、重命名及回收站。默认单文件上限 20 GiB。
- **协作与分享**：按用户或角色给文件和目录授权，也可创建带截止时间的链接。移入回收站会暂停分享，恢复后未撤销且未过期的链接继续可用。
- **可选私聊**：添加好友、发送消息、引用已有网盘文件。新版设备传输需要双方设备上线，原件不作为网盘文件保存，清除浏览器数据可能导致原件丢失。

> **删除与费用**：回收站保留 30 天。到期清理和手动永久删除均为逻辑归档，管理员仍可恢复。R2 原件和缩略图仍占用存储并可能产生费用。撤销分享后，先前签发的临时地址在自身到期前仍可能有效，最长 10 分钟。

## 本地试用，不需要 R2 密钥

准备 Node.js 24、npm、Docker、Bash 和 OpenSSL。在仓库根目录执行：

```bash
npm ci
npm run build
bash scripts/demo.sh
```

看到 `BROWSER_FIXTURE_READY` 后打开 **http://127.0.0.1:4179**。普通账号为 `demo`，密码为 `Demo-Fixture-2026!`。演示只监听本机，使用临时 PostgreSQL 18 和内存对象存储。按 Ctrl+C 结束并清理容器。**仅限模拟数据，请勿上传私人文件或将演示服务暴露到公网。**

## 连接自己的存储

1. 创建专用私有 R2 桶，关闭公共访问。按[部署说明](docs/DEPLOYMENT.md)配置 CORS，允许站点来源并暴露 `ETag`。
2. 为应用准备独立 PostgreSQL 18 数据库。直接运行 Node 时设置 `DATABASE_URL`、`PUBLIC_ORIGIN`、`HOST` 和 [.env.example](.env.example) 中的 R2 与初始密码变量。请通过进程环境注入，示例文件本身不会自动加载。
3. 开发时使用 `HOST=127.0.0.1`、`PUBLIC_ORIGIN=http://localhost:5173`，运行 `npm run dev`，由 Vite 将 API 转发到 3000 端口。首次启动创建 admin 和 demo，务必设置两个不同的强密码。重启不会重置密码。
4. 正式部署请使用 HTTPS、受保护的环境文件和独立备份。先替换示例域名与 IP，再执行[生产部署流程](docs/DEPLOYMENT.md)。演示脚本不适用于生产。

## 开发与测试

前端：Vue 3、TypeScript、Vite。后端：Fastify、PostgreSQL、R2 S3 API。参见 [API 约定](docs/API_CONTRACT.md) 与 [上传恢复](docs/UPLOAD_STABILITY.md)。

另建本机专用空库 `self_storage_test`，通过环境变量 `TEST_DATABASE_URL` 传入其连接串，测试会创建和删除 schema。请先构建，浏览器测试需要本机 Chrome 或 Playwright Chromium。

```bash
npm test
npm run test:e2e
CHAT_E2E_REFERENCE_ONLY=1 npm run test:e2e -- chat-reference-only
CHAT_E2E_V2=1 npm run test:e2e -- chat-device-v2
python3 -B -m unittest deploy.tests.test_templates deploy.tests.test_preflight
```

提交问题时请移除账号、域名、签名链接和凭据。参见[安全说明](SECURITY.md)。

## [赞助项目](docs/SPONSOR.md)

如果 R2 Drive 对你有帮助，欢迎通过微信或支付宝请作者喝杯咖啡。赞助完全自愿，不影响任何功能。
