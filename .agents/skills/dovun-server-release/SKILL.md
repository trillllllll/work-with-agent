---
name: dovun-server-release
description: Deploy committed Dovun source to the production server behind https://wwa.cby.red with backup, rollback image, isolated precheck and public verification. Use when 用户明确授权线上发布、服务器部署、双端发布中的服务器端。界面改动不自动授权服务器部署。Does not install the macOS app (see dovun-local-install).
---

# Dovun 服务器发布

线上发布按用户授权单独执行。界面改动、本机安装都不自动授权服务器部署。

## 当前线上位置（每次仍要核对）

- 公网 `https://wwa.cby.red`，SSH `root@1.14.75.14`（密钥 `~/.ssh/dovun_vps_key`）。
- 已知运行根 `/opt/dovun-release-20261026`，配置 `compose-production.json`，compose 项目 `dovun-production`，容器名 `work-with-agent`。
- 实际数据为运行根下的 `data/dovun.db`，挂载 `data -> /data`；nginx 443 转到 `127.0.0.1:12716`（容器 3016）。
- 每次发布都要核对实际容器、镜像、挂载和有效配置，不能只凭名称判断。核对结果和以上任一项不符时停下来问用户。

## 硬规则

- 不能混用应用、目录或数据库。不要覆盖运行配置（`.env`、compose 文件里的凭据）和数据目录。
- 禁止执行 `docker system df`（包括 `-v`），不做无界 Docker 统计。构建和查询设置资源限制或超时。
- 不擅自重启主机或 Docker，不清理镜像、卷及数据。
- VPS 不能从 GitHub `git pull`。用本地 `git archive` 打包已提交源码后上传。
- 凭据不进入文档、日志或命令参数。临时认证材料、含凭据的临时 compose 文件用后清理。

## 1. 发布前检查（本地）

1. 核对分支和目标提交，记下完整哈希。工作区未提交的改动不进入发布。
2. 用 `dovun-app-knowledge` 确认手册与本次功能一致。
3. 测试和代码复核已完成。
4. 查本次跨度：`git diff <线上提交>..<目标提交> -- server/prisma`，确认有没有新迁移。线上提交以服务器上 `current-release.json` 回执或运行镜像标签为准。
5. 读最近一份 `docs/design/dovun/release-*.md`，沿用上一次的镜像构建方式和基镜像。

## 2. 准备构建上下文

- 源码：`git archive <提交> -o /tmp/dovun-<短哈希>-source.tar`，上传后在服务器 `releases/<短哈希>/` 下留档。
- 本地产物或其他文件打包时必须用 `COPYFILE_DISABLE=1 tar -czf …`。macOS bsdtar 默认把扩展属性打成 AppleDouble `._*` 条目，Linux 会解成真实文件污染镜像。服务器解包后 `find <目录> -name '._*' | wc -l` 必须为 0。
- 记下上传包的 sha256，服务器端复核一致。

## 3. 构建镜像

- 近几次用的是增量重建：`Dockerfile.release` 以当前线上镜像为基础（`FROM dovun:<版本>-<旧短哈希>`），替换 server/client 构建产物、`prisma` 目录，执行 `prisma generate`。
- 版本号运行时从 `/app/package.json` 读取。版本有变化时，根目录和 server 的 `package.json` 必须带进镜像。
- 镜像标签 `dovun:<版本>-<短哈希>`，并打 revision 标签。构建加内存和时间限制。

## 4. 隔离预检

在不影响线上的前提下先跑一遍新镜像：

1. `sqlite3 data/dovun.db ".backup <临时路径>"` 取生产库一致性副本。
2. 用新镜像、独立容器名、临时数据目录启动，限制资源并断网，例如 `network_mode: none`、`mem_limit: 1g`、`cpus: 0.5`。
3. 确认：容器 `healthy`、`OOMKilled=false`；`prisma migrate status` 无待执行迁移或迁移按预期执行；容器内 `/api/v1/server/info` 返回 `mode=server` 和本次版本；首页资源是本次构建；`app-knowledge.js` 含本次手册标记。
4. 删除副本、临时容器和临时 compose 文件。

## 5. 备份与切换

1. 在线备份到 `/opt/backups/dovun/<YYYYMMDD>-<短哈希>/`：数据库 `.backup` 后压缩并记 sha256，`PRAGMA quick_check` 为 ok；附 compose 副本和权限 0600 的 `.env` 副本。
2. 旧镜像打回滚标签 `dovun:rollback-<YYYYMMDD>-<旧短哈希>`，保留不删。
3. 只改 compose 的 `image` 和 revision 标签，然后 `docker compose up -d` 重建。不改 `.env`、挂载和端口。
4. 确认 `healthy`、`restarts=0`、`OOMKilled=false`，迁移状态正常。
5. 前后对照业务数据：主要表（tasks、topics、Material、messages 等）行数或逐行哈希一致，`.env` 未改动。
6. 在运行根写回执 `releases/<短哈希>/receipt.json`，更新 `current-release.json`，并做 JSON 校验。

回滚路径：镜像级切回回滚标签；数据级用第 1 步的备份恢复。

## 6. 公网验收

本机请求绕过代理（例如 `curl --noproxy '*'`）：

- `/api/v1/server/info` 的 `mode` 为 `server`，版本与本次源码一致。
- 线上 `index.html` 引用的 `assets/index-*.js`、`assets/index-*.css` 与本次构建一致，公网下载后 sha256 与镜像内文件一致。
- 实际镜像对应本次提交。
- 相关业务流程：用容器内的临时认证探针读取任务、同步状态等，凭据不出容器，脚本和临时会话用后清理。草稿与同步修复必须覆盖旧数据及登录后的同步，不能只验证页面打开。

## 双端发布

- 两端发布时分别验收源码、数据和资源。只有同次发布两端时，才要求两端资源与本次产物一致。
- 只部署服务器不会更新本机安装包，不得宣称两端都已更新。本机部分用 `dovun-local-install`。

## 记录

在 `docs/design/dovun/release-<YYYYMMDD>-<短哈希>.md` 记录：发布内容和提交跨度、手册核对、构建上下文和镜像、备份与回滚标签、切换结果、公网验收、验收边界和已知事项（例如磁盘使用率）。格式参照已有的 `release-*.md`。记录里不写密钥、令牌或完整配置。
