# R2 Drive 部署与回滚

**先替换示例地址。** 在本地部署副本中，将 `deploy/` 下的 `drive.example.com` 换成站点域名，再将 `deploy/preflight.py` 的 `ZONE` 设为真实 DNS 区域。将 `192.0.2.42` 换成服务器公网 IPv4（包括可选的 TURN 配置），同步更新 CORS 和证书路径。运行 `git grep -nE "example[.]com|192[.]0[.]2[.]42" -- deploy` 检查遗漏。不要把部署副本推回公开仓库。

> 本文件为操作包；编写与本地测试不等于生产部署。脚本仅检查 DNS、证书、R2 桶和 CORS，**不创建或修改它们，也不安装 Nginx 站点**。不使用 MinIO；浏览器用短期签名 URL 直接访问 Cloudflare R2。

## 1. 边界与先决条件

- 目标：`192.0.2.42`、x86_64 Linux、Docker、`docker-compose 1.29.2`、Python 3、curl、`dig`、`flock`、`ip`、`ss`、nginx；本机 Docker socket。Compose 项目固定为 `self-storage`。
- 应用仅发布 `127.0.0.1:18110`；数据库不发布宿主端口。应用 384 MiB，PostgreSQL 256 MiB，专用卷 `self-storage-pg18-data` 挂载到 PostgreSQL 18 的 `/var/lib/postgresql`，专用网络 `self-storage-net`。首次启动只创建 `self_storage` 数据库及同名非超级用户，初始化管理员仅供 DB 容器维护。
- 发布不读取宿主机剩余内存，也不设置可用内存阈值。保留 Docker 数据盘 2 GiB 空闲和容器内存限制支持检查。恢复演练额外要求至少 768 MiB 当前可用内存和 `max(2 GiB, 4×备份大小)` 的空闲空间；高度可压缩数据可能需要更多空间。
- Compose 1.29 会兼容连字符被去掉的历史项目名。脚本发现 `selfstorage` 项目或同名卷、网络、容器未带本项目标记时会停止。禁止绕开检查、`docker-compose down -v`、全局清理或修改其他项目的镜像标签。
- 公网域名必须由权威 DNS 直接指向目标 IP；脚本比较系统及两个独立递归解析器的 NS 集合，并逐个查询权威 NS，要求唯一目标 A、无 AAAA/CNAME 且系统解析一致，不要求 Cloudflare 代理。当前证书须能由本机和公网 HTTPS 验证通过，且 Nginx 返回 `X-Self-Storage-Site: self-storage`。检查请求不要求应用已启动，Nginx 后端尚未启动时也可返回带标记的 502。
- 本机和公网 HTTPS 必须走到独立站点。需要在正式操作时**另行**申请可信证书并安装 `deploy/nginx-self-storage.conf`。参考文件独立记录站点访问日志，格式只有客户端地址、方法、状态码和耗时，不记录 URL、查询串、Referer 或 bearer 分享链接；站点级错误日志写入 `/dev/null`，避免 Nginx 错误消息记录带令牌的请求路径，代价是该站点无持久化 Nginx 错误日志。其他站点日志和配置保持原样。证书续期及诊断需由运维另行安排。
- 严禁复用其他项目的存储桶、数据库卷、环境文件、访问密钥或日志。Cloudflare R2 应新建本应用专用私有桶；公网读必须保持关闭。

## 2. 权威 DNS、Cloudflare R2 与 HTTPS：由部署者配置

使用对应 DNS 和 Cloudflare R2 管理界面处理，部署脚本不代办：

1. 确认权威 DNS 的 `drive.example.com` 唯一 A 记录直接指向目标；已有正确记录时保持不动。避免变更其他记录。
2. 新建本应用独立 R2 桶，申请仅限该桶的 **Object Read & Write** 凭据，供后端执行 multipart、HEAD、删除及签名。推荐另备 Cloudflare 管理 API Token：账户级 **Workers R2 Storage Read**；用于只读核验 R2 CORS、r2.dev 及所有自定义域状态，DNS 不使用 Cloudflare。仅有 R2 对象读写权限的 S3 凭据不等同于 Cloudflare REST Token。脚本不创建 Token。
3. 在该桶的 CORS 中设置以下规则，且与现有其他桶完全隔离。`ETag` 是浏览器完成 multipart 所必需的响应头。应用操作与 HTML 页面均通过同源 `/api`；文件内容直传 R2。

```json
[
  {
    "AllowedOrigins": ["https://drive.example.com"],
    "AllowedMethods": ["GET", "HEAD", "PUT"],
    "AllowedHeaders": ["Content-Type"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

4. 预先取得匹配域名、受信任且未过期的证书，把模板中的路径核对为实际证书；在 `/etc/nginx/sites-available/` / `sites-enabled/` 建立**仅属于本应用**的新站点并单独验证 `nginx -t`，在获得上线执行指令后才 reload Nginx。HTTP 模板仅在 `/.well-known/acme-challenge/` 下读取 `/var/lib/self-storage-acme`，其他路径仍重定向 HTTPS。首次签发时因 HTTPS 模板引用尚不存在的证书，须由主助手先独立配置仅含此 challenge location 的临时 HTTP 站点，准备 `/var/lib/self-storage-acme/.well-known/acme-challenge` 并用 certbot webroot 首签；确认证书后再装载完整模板，续期仍用同一 webroot。不要覆盖其他站点。模板中的 `log_format` 位于 `http` 上下文；若宿主不是常规 `sites-enabled` 布局，请先确认 include 位置。reload 仅加载 Nginx 配置，不重启 DJI 容器；失败时仅撤回本应用新建的站点链接。
5. 证书、DNS 和 CORS 校验属于只读检查；对 R2 凭据的实际上传、分片、ETag、下载及权限范围，需要在获得真实上线/验收指令后用本应用专用测试对象验收。单纯打开管理页面或查看 CORS 不证明写入权限。

### 无管理 Token 时的短时人工证据门禁

若暂未取得上述只读管理 Token，`cloudflare.env` 仍需设置正确的 `CF_ACCOUNT_ID`，并**删除** `CF_API_TOKEN` 这一行。操作员须在 Cloudflare R2 UI 核对桶的完整 CORS、r2.dev 公共访问关闭和自定义域为空。建议保存两份原始只读 AX 快照至 `/etc/self-storage/evidence/cors.ax.txt`、`public-access.ax.txt`；DNS 始终通过权威 NS 自动检查，不使用人工覆盖。该目录必须 root:root `0700`，文件 root:root `0600`，且各次采集及核验记录均须在最近 **10 分钟**内。快照必须能辨识账户、桶与相应设置；不要采集 Token、对象列表或其他秘密页面。

保存原始 UTF-8 无障碍树文本，首行使用 `Captured-At-UTC: <ISO-8601 UTC>`。证据只存放在服务器的受保护目录，不要提交到 Git。若页面包含凭据，停止采集，改用只读管理 API。

以 `deploy/cloudflare-attestation.example.json` 为格式，在 `/etc/self-storage/cloudflare-attestation.json` 手工填写 UTC `checkedAt`、操作员标识、账户 ID、桶名、**实际** CORS/私有状态及两份证据 SHA-256，`evidenceMode` 为 `ax`，文件 root:root `0600`；禁止符号链接。可通过 `sha256sum /etc/self-storage/evidence/*.ax.txt` 获取哈希。脚本核对目标、权限、时间、哈希，并核验 AX 快照中显示的 CORS、开发域关闭与自定义域为空；有已禁用自定义域时请使用管理 API。任何缺项、超时或公开状态不合格均停止。该方式是可审计的人工断言，不是 Cloudflare API 的自动证明，操作员对快照真实性和时效负责。

存在 `CF_API_TOKEN` 时必须完成 API 检查；Token 无效、无权限或 API 失败会直接停止，不会自动退回人工断言。权威 DNS 和本机／公网 HTTPS 探测仍独立执行，任一失败均停止。

## 3. 受保护配置

所有示例均为占位符；不要把实际凭据放在仓库、命令参数、聊天、截图或 CI 日志中。以下在目标服务器执行，目录须 root:root `0700`，文件 root:root `0600` 或 `0400`，不允许符号链接。禁止 `set -x`。

```sh
sudo install -d -o root -g root -m 0700 /etc/self-storage
sudo install -o root -g root -m 0600 .env.example /etc/self-storage/app.env
sudo install -o root -g root -m 0600 deploy/postgres.env.example /etc/self-storage/postgres.env
sudo install -o root -g root -m 0600 deploy/cloudflare.env.example /etc/self-storage/cloudflare.env
sudo install -o root -g root -m 0600 deploy/postgres-image.env.example /etc/self-storage/postgres-image.env
```

由操作员在安全终端编辑这四个文件，使用 `KEY=字面值`，不得带引号、空格、`$` 或 shell 展开。实际值只允许字母、数字及 `_./:@-`；随机密码可使用安全方式生成的十六进制字符串并直接写入文件。两个 `APP_DATABASE_PASSWORD` 必须相同；它与 `POSTGRES_PASSWORD` 必须不同，两个初始账号密码也须不同。应用密码至少 16 字符，数据库管理员密码至少 24 字符。初始密码仅在用户不存在时使用，修改文件不会重置已有用户口令；更换已有数据库密码必须走受控的独立变更，不能仅修改 env 文件。

`app.env` 只给应用；`postgres.env` 只给 DB；Cloudflare 管理 Token 不注入任何容器。环境变量可由具有 Docker 主机管理权限的人员查看，故 Docker 权限本身必须严格限制。`R2_ENDPOINT` 是对应账户的官方 HTTPS S3 API 端点，`R2_REGION=auto`。`MAX_UPLOAD_BYTES` 可选，不填时使用应用默认值；填写时必须是正整数且不超过 `167772160000` 字节（10000 个 16 MiB 分片）。示例文件中的占位符会被前置检查拒绝。

`postgres-image.env` 中：

```text
SELF_STORAGE_POSTGRES_IMAGE=self-storage-postgres:18.6-<镜像ID的前12位>
SELF_STORAGE_POSTGRES_IMAGE_ID=sha256:<完整64位镜像ID>
```

将尖括号内容替换为实际镜像 ID；这是镜像元数据，不是凭据。专属标签末尾必须与完整镜像 ID 前 12 位一致，允许未来显式指定其他 PostgreSQL 18 补丁版本。数据库容器已存在时，其实际镜像 ID 与本文件不一致会停止发布；数据库版本升级要单独设计和演练。

## 4. 开发机构建、生成清单与传输

在开发机预拉 `node:24.20.0-bookworm-slim` 和 `postgres:18.6-alpine` 的 `linux/amd64` 镜像。Dockerfile 的 Node 基础镜像同时固定到该版本的 amd64 清单 SHA-256；构建脚本核对预拉的 Node image ID，执行 `npm ci` 和根工作区 `npm run build`。脚本先确认 `server/package.json` 和 lockfile 均精确锁定 `@fastify/static` 10.1.10，并在构建前后复核 lockfile 哈希；若依赖更新须先审查并同步更新此门禁。`.privacy-fix`、`.handoff-backup`、交接 patch/verification 等同时从 Docker 上下文和源码指纹排除。构建使用临时专属标签，只允许覆盖带本项目标记的发布标签。运行镜像包含 `server/dist`、`server/migrations` 和 `web/dist`，并以非 root 用户运行。构建要求恰有一个 `003_*.sql`，运行时镜像声明 `io.r2drive.self-storage.lifecycle=logical-retention-v1`；标记只是声明，必须结合源码、迁移和测试独立验证真实兼容能力。不要把 env 文件放入构建上下文。

```sh
mkdir -p /tmp/self-storage-release
./deploy/build-release.sh /tmp/self-storage-release
```

输出应用 tar 和 `self-storage-app-linux-amd64.manifest.json`；后者记录 tar SHA-256、应用 image ID、`linux/amd64`、锁定的 Node 清单 digest、base image ID、lockfile 和 Docker 构建输入的 SHA-256 及静态插件版本。脚本会在构建前后比较源码指纹，不会覆盖已有输出。传输镜像后通过独立可信渠道传达 SHA-256；manifest 是可检查清单，并非签名。

准备专属 PostgreSQL 归档时，仅添加本应用新标签；若该标签已存在但指向不同 image ID，立即停止：

```bash
pg_id=$(docker image inspect -f '{{.Id}}' postgres:18.6-alpine)
pg_platform=$(docker image inspect -f '{{.Os}}/{{.Architecture}}' postgres:18.6-alpine)
[[ $pg_platform == linux/amd64 && $pg_id =~ ^sha256:[a-f0-9]{64}$ ]] || exit 1
pg_tag="self-storage-postgres:18.6-${pg_id:7:12}"
if docker image inspect "$pg_tag" >/dev/null 2>&1; then
  [[ $(docker image inspect -f '{{.Id}}' "$pg_tag") == "$pg_id" ]] || exit 1
else
  docker tag "$pg_id" "$pg_tag"
fi
docker image save -o /tmp/self-storage-release/self-storage-pg18.tar "$pg_tag"
sha256sum /tmp/self-storage-release/self-storage-pg18.tar
printf '专属镜像引用: %s\n镜像 ID: %s\n' "$pg_tag" "$pg_id"
```

将该专属引用及 ID 写入目标的 `postgres-image.env`。通过受控渠道传送源码中的 `deploy/`、两个 tar 和应用 manifest；不要传送本机 `.env`、密钥或其他项目文件。务必在装载前核对 tar SHA-256。

## 5. 正式发布（仅在获得生产执行指令后）

**启用细粒度权限（004）前**：先替换目标机使用的整套 `deploy/` 工具并核对 SHA-256，确认日常发布及回滚入口使用这套脚本。新工具会把已应用 004 的库识别为 `PERMISSIONS`，拒绝缺少 `acl-v1` 标签的旧镜像。迁移成功后不得再调用旧 `rollback.sh`，也不得手动让 003 镜像连接此库。故障时保持应用停止，或用已验收的 `acl-v1` 镜像恢复；数据库卷与 R2 均不回退。

在目标服务器、源码包根目录运行：

```sh
sudo ./deploy/load-postgres-image.sh /安全路径/self-storage-pg18.tar <独立核对过的PG归档SHA256>
sudo ./deploy/deploy.sh /安全路径/self-storage-app-linux-amd64.tar <独立核对过的应用归档SHA256>
```

PG 装载器验证 archive 只有本项目专属 tag、内容 image ID 和 `linux/amd64`，并运行无网络、无数据卷的临时镜像检查，核对 `postgres --version` 与标签补丁版一致且 `PGDATA=/var/lib/postgresql/18/docker`；不会给 `postgres:18` 或其他共享镜像打标签。如果专属 tag 已指向不同 ID 则停止。

发布顺序：取得项目锁并核验项目归属、旧容器、发布 tag、应用归档 SHA-256、架构与生命周期标记；停止本项目旧 app 并确认已退出；然后执行完整 preflight（包括目标主机出口 IP、端口、证书、Nginx、权威 DNS、R2 CORS/私有桶状态与文件权限）；检查专用数据库与迁移状态，在停止旧写入的状态下 `pg_dump`、记录上一版 ID；最后核对装载的 image ID，启动新 app，由其执行迁移。归档检查同时核对 OCI 清单的内容摘要与实际配置对应，不能只信外部 tag 或 manifest。它只会创建/启动本项目 DB 和 app；已有 DB 不会因发布而重建。

停止后、启动新 app 之前若 preflight 或备份失败，仅在重新核验数据库迁移状态、容器及镜像仍匹配且镜像符合生命周期门禁后，才尝试恢复原 app；例如 003 之前的旧版可恢复，003 已存在时仅有 `logical-retention-v1` 标记的兼容镜像可恢复。状态查询失败、部分迁移或发现其他会话时不自动恢复。新 app 一旦可能启动过，即使迁移结果未知或事务失败，也绝不自动启动旧版；脚本尝试停止新 app，停止结果无法确认时要求人工核查。数据库卷和 R2 保留。部署与回滚就绪检查使用连接真实数据库的 `/api/health`；随后部署额外检查本机与公网 HTTPS 的匿名 `/api/auth/me`。首次无上一版时使用下述停机回滚。

执行窗口禁止独立的手动 Compose 操作或其他数据库客户端/迁移器；项目锁只协调本项目脚本，不是其他管理员或外部客户端的全局锁。脚本发现其他数据库会话、初始化迁移锁占用、状态不明或部分迁移时将终止；检查结束后的外部并发写入仍必须靠操作隔离避免。

Compose 固定以项目根目录作为 `--project-directory`，初始化文件的挂载源是 `./deploy/postgres-init.sh`；脚本缺失、为目录或符号链接时预检停止。如果 PostgreSQL 数据目录已初始化但专用角色/库缺失，修正挂载或重启容器不会令官方 entrypoint 自动重跑初始化。由操作员先核实容器标签、卷及角色/库状态，再对该独立实例制定显式补建；如曾部分创建，须先逐项核查，禁止通过删除或重建卷“修复”。

脚本不会验证 R2 对象写入权限，也不会替代真实浏览器验收。上线后应分别确认登录、直接上传、缩略图、分片恢复、读取 ETag、分享及撤销、重启后数据存在；限制测试对象为本应用专用桶，避免输出签名 URL 或账号凭据。

## 6. 备份、隔离演练与回滚

```sh
sudo ./deploy/backup.sh
sudo ./deploy/restore-rehearsal.sh /var/lib/self-storage/backups/self-storage-实际文件名.dump
```

备份为 PostgreSQL `pg_dump -Fc`，`0600`，含独立 SHA-256 文件，且做 `pg_restore --list` 检查。恢复演练先校验 hash，只新建带唯一标记的临时网络隔离数据库与临时卷；恢复后检查五张契约表，结束时仅删除本次演练资源，永不向正式数据库恢复，也不访问或删除 R2 对象。正式数据恢复需要另行制定停写、DB 与对象一致性和事务边界方案：数据库快照本身不包含 R2 对象，也无法保证二者在备份时原子一致。备份需要异机加密保存和定期演练，具体保留周期由运维另定。

```sh
# 任意版本：先停止本应用，保留 DB 容器、卷、R2 和所有其他服务
sudo ./deploy/rollback.sh --stop
# 经人工确认上一版兼容当前数据库 schema 后，才执行应用镜像回滚
sudo ./deploy/rollback.sh --schema-compatible
```

`--schema-compatible` 先获取本项目操作锁并停止当前 app，确认退出后查询数据库；只要任何 `purge_started_at` 非空、存在其他数据库会话、迁移状态部分或未知、查询失败，就中止。数据库出现迁移 003 或更高版本后，目标镜像必须具备 `io.r2drive.self-storage.lifecycle=logical-retention-v1`，即使手动传入 `--schema-compatible` 也不能启动不具备该能力的物理删除/旧认证镜像；在 003 之前，目标仍须具备 `io.r2drive.self-storage.purge-guard=v1` 或生命周期标记。发生中止时只有再次查询到清晰状态且原镜像符合相应门禁，才尝试恢复原 app；否则需人工处理。标记只是声明，操作员仍须独立审查镜像来源、真实能力及 schema 兼容性。

满足门禁后才只重建本应用容器并检查健康状态，不回滚 PostgreSQL schema、数据或 R2。首次部署没有旧 image ID；迁移不可逆或兼容性未知时使用 `--stop` 并另行处理恢复。保留旧 image ID 对应镜像，切勿运行全局镜像 prune。两种回滚都不会 reload Nginx、改 DNS、删除 DB 卷或 R2 对象。

## 7. 本地验证

```sh
python3 -m unittest discover -s deploy/tests -v
for f in deploy/*.sh; do bash -n "$f"; done
node --check deploy/start.mjs
```

隔离数据库门禁测试覆盖 001/002、真实 003、故意失败的 003 事务、部分迁移和初始化锁竞争；发布及回滚脚本模拟覆盖镜像能力、停机先于预检和备份、迁移失败及恢复门禁。测试使用本机 `docker/compose:1.29.2`、`postgres:18.6-alpine` 的 `linux/amd64` 镜像和可用的 Nginx 测试镜像；缺少镜像时相关测试会标记跳过。应用集成测试默认使用当前源码和 lockfile 构建唯一的本地测试镜像，核对镜像中的源码指纹；显式设置 `SELF_STORAGE_TEST_IMAGE` 时同样验证指纹，拒绝陈旧镜像。数据库集成测试创建唯一标签、无网络、临时文件系统的容器，在 PG18 应用非超级用户身份下应用迁移、备份及恢复到另一个隔离实例。应用镜像测试启动后会关闭其专用测试数据库，确认 `/api/health` 与镜像健康检查均转为失败。Nginx 测试确认 ACME challenge 可读、其他请求跳转且模拟分享令牌未出现在站点日志。测试结束时仅删除自身测试容器、网络及本次临时标签。

参考：[PostgreSQL 18 官方镜像的数据目录](https://hub.docker.com/_/postgres)、[Cloudflare R2 CORS](https://developers.cloudflare.com/r2/buckets/cors/)、[Cloudflare R2 凭据权限](https://developers.cloudflare.com/r2/api/tokens/)。

## 好友聊天上线与回退

- 默认关闭。要开启好友、文字和「从网盘选择」发图／视频，设置 `CHAT_ENABLED=true`，不设置任何 `CHAT_R2_*`。好友、消息、撤回/到期及媒体引用保存在 PostgreSQL。聊天读已有网盘原件，不新增 R2 对象、不改网盘桶配置；焚毁只移除聊天中的访问权限，不删除原件。已有独立上传清理账本时，启动前必须保留原聊天桶配置直到账本清空。
- 只有启用**旧版**「从设备选择」R2 直传，才另建独立私有聊天桶，完整配置 `CHAT_R2_BUCKET`、`CHAT_R2_ACCESS_KEY_ID` 和 `CHAT_R2_SECRET_ACCESS_KEY`。令牌仅限聊天桶 Object Read & Write，不复用网盘密钥。聊天桶使用单站点 CORS（允许 PUT 并暴露 ETag）、禁用公开访问，部署前置检查要求 Cloudflare 只读管理 Token 并回读两个桶。
- 引用模式先在隔离环境用两个普通账号核对好友邀请和接受、文字、已在网盘的图片与视频、非会话成员拒绝访问，以及关闭设备直传。独立直传模式还要验证真实 R2 分片、视频 Range、到期和清理任务重启；用聊天桶凭据在存储侧确认测试对象已不存在，并独立确认网盘原件哈希未变。核对应用服务器出网和并发流容量。聊天媒体经应用流式返回；SSE 和聊天媒体响应发送 `X-Accel-Buffering: no`，反代应遵循且跳过缓存。
- 优先使用 `CHAT_ENABLED=false` 回退访问：保留聊天桶凭据和新版服务，让到期和删除重试继续运行，普通网盘不变。应先演练镜像回退；恢复更旧镜像前确认遗留清理任务已处理或有独立续跑安排。不要删除数据库卷或恢复旧快照来撤掉功能。
- 焚毁不是端到端加密或抹盘：既有数据库备份可能含备份当时的聊天内容，应限制访问、到期轮换；从旧备份恢复到生产前必须先离线核对焚毁/清空状态，未经核对时保持聊天关闭。
- 存储侧冒烟命令：在可信本地终端注入上述环境，再运行 `CHAT_R2_SMOKE=yes ./node_modules/.bin/tsx e2e/real-chat-r2.ts`；只允许名称以 `-test` 结尾的独立聊天桶。命令用夹具视频核对 R2 分片 ETag、Range、物理删除及 HEAD 不存在；完整双账号业务与 iPhone Safari 仍需单独复测。

### V2 消息、通讯录与设备附件（迁移 102）

1. **默认不开。** 保留 CHAT_ENABLED 和现有桶配置。两位测试用户才加入 CHAT_V2_USERS；正式放量才用 CHAT_V2_ENABLED=true。两端均须在名单内才能发送设备附件。用户名调整后要同步核验名单。仅单台应用实例提供内存信令；扩容前另行设计跨实例路由。
2. **独立 TURN**：应用和中继在受保护配置中共享专用随机密钥（建议 32 字节十六进制），用 CHAT_TURN_URLS 指向可公网到达的鉴权 TURN 地址，推荐同时提供 UDP 与经过有效证书校验的 TCP/TLS。密钥不发给客户端；只有存在待传附件的参与账号可取 10 分钟的中继凭证。无需代理 HTTP 媒体、创建 R2 桶或添加数据库二进制字段。不要把本地回环测试配置部署到公网。
3. **中继资源边界**：部署前单独核验公网带宽额度、并发分配数、内存/流量上限及安全组。只允许必要监听与分配端口；禁止匿名、私网/环回/组播/云元数据目标，禁用管理控制台和载荷抓包，不记录 SDP、凭证或原件。如共享主机余量不足，另配中继或扩容，不重启其它业务。文件哈希证明内容一致，不代表防复制；收件方可自行另存。
4. **验收**：在隔离本机 self_storage_test 上先 build、npm test、标准 test:e2e，再分别执行 CHAT_E2E_REFERENCE_ONLY=1 的旧版浏览器测试、CHAT_E2E_V2=1 的 chat-device-v2.spec.ts；注入测试 TURN 配置加 CHAT_TEST_RELAY=1 复跑，必须观测到 relay 候选。实机用测试账号在 iPhone Safari 选相册图片和视频、关闭接收页、刷新发送页，重新打开后对比哈希、播放/拖动、键盘与红点。手机模拟不能替代实机。开关、备份和健康检查走原有发布流程；部署前不清理任何网盘对象。
5. **回退**：在服务器项目根目录执行 deploy/disable-chat-v2.sh --apply，只撤掉两个 v2 开关，用正在运行的原镜像重建 app。数据库和客户端缓存保留；基础聊天仍按 CHAT_ENABLED 工作。不要降级 schema 或使用旧镜像解释 102 的设备消息。再次打开新版，未完成的队列需原设备仍保存原件。
