---
name: dovun-server-release
description: Deploy verified Dovun application artifacts to the production server behind https://wwa.cby.red with backup, rollback image, isolated precheck and public verification. Use when 用户明确授权线上发布、服务器部署、双端发布中的服务器端。界面改动不自动授权服务器部署。Does not install the macOS app (see dovun-local-install).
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
- VPS 不能从 GitHub 拉取源码。日常从 Mac 上传已验证的 CI 应用薄包。源码归档和整镜像仅用于单独批准的例外。
- 凭据不进入文档、日志或命令参数。临时认证材料、含凭据的临时 compose 文件用后清理。

## 设计取舍与风险核对（2026-12-03）

- 2026-12-02 本地健康回执记录，`405eee6` 复用了旧线上镜像，应用构建上下文 7,015,387 B，另上传并留存 51,418,254 B 源码归档。日常方案由 Linux CI 交付一个应用包，经 Mac 上传，VPS 复用本地已核对的运行镜像。另一方案是推送 OCI 镜像并从 VPS 拉取，缓存命中时也只传新层；缓存未命中、基镜像更新或镜像链漂移时会多传层，还需要仓库、VPS 拉取认证和额外磁盘预算。
- 目标固定到完整提交。Mac 依据可信的 Actions 运行记录取包哈希，再独立对照 Git 提交、预期线上 revision、镜像 ID 和包内清单。散列用来验完整性，来源信任建立在已审查的工作流、目标代码和 GitHub 运行记录上。线上基线未知、运行镜像不符或运行输入改变即停止薄包流程。
- 中断上传保留为 `.partial`，VPS 核对完整包散列以后才允许导入。构建预算包含上传暂存、展开目录和新镜像层，发布预算继续包含隔离预检数据库副本、在线备份、WAL、迁移、快照峰值及回滚。上次回执记录，即使构建和切换健康，SQLite 定时快照仍曾因空间不足失败。CI 构建只搬走编译工作。
- 依赖、镜像运行时、原生模块或 Prisma 客户端基线需要重建，按另行批准的完整重建流程处理。CI 不可用时，另行批准后才可在可信主机从同一提交重做薄包，兼容要求仍适用。完整镜像传输和旧源码归档都只用于单独批准的例外。

## 1. 核对目标和线上基线

1. 按本 Skill 核对实际应用、compose、挂载和当前健康状态。从正在运行的容器取得 Docker image ID，再读取该镜像的完整 revision 和 Linux 架构。将这些值与最近一次成功的 `current-release.json`、发布回执、Git 提交交叉核对。镜像标签、短 SHA 和版本号只能辅助识别。运行镜像与回执不一致、实际状态无法确认、基线提交不在本地 Git 或基线不是目标的祖先时，停止。
2. 记录 `TARGET_SHA`、`BASE_SHA`（完整 40 位小写 Git SHA）和 `BASE_IMAGE_ID`（`sha256:` 加 64 位镜像 ID）。用下面的命令检查这次发布跨度。核对应用内手册与目标行为，完成相关测试和人工代码复核。

   ~~~sh
   git diff --name-status "$BASE_SHA" "$TARGET_SHA" -- \
     package.json package-lock.json server/package.json client/package.json \
     server/Dockerfile server/Dockerfile.dockerignore .dockerignore docker-compose.yml \
     server/prisma scripts/reconcile-workspaces.mjs scripts/verify-workspace-files.mjs
   git diff "$BASE_SHA" "$TARGET_SHA" -- server/prisma
   python3 -B scripts/server-release-artifact.py check \
     --target "$TARGET_SHA" --base "$BASE_SHA" --base-image "$BASE_IMAGE_ID"
   ~~~

3. 核对 Node、OS/架构、系统包、启动方式、依赖解析、原生模块/ABI（例如 Sharp 和 Canvas）、Prisma CLI/客户端、generator、datasource 和 engine。在 Dockerfile、对应锁文件及运行代码 diff 中查变更。镜像来自已核对的同一条 Linux amd64 运行时链，且含上次预检通过的运行依赖。工具对比清单和整个 lock（仅忽略版本号字段）、Dockerfile、容器构建输入及 npm/Prisma 配置。整个 lock 纳入门禁，因为运行镜像会另装 Prisma CLI，`devOptional` 与解析变化有可能进入该路径。源代码若开始要求不同的 Node ABI、系统库或改用现有镜像没有的执行环境，即使工具无差异也停止。常规模型、字段和迁移 SQL 可随包交付，Prisma 使用继承镜像中的 CLI/引擎在断网构建中重新生成。审查迁移 SQL、历史迁移和回滚兼容性，隔离 SQLite 预检及备份照常执行。

## 2. Linux CI 生成，Mac 下载验包

- 在 GitHub Actions 的 **Server application artifact**（`.github/workflows/server-artifact.yml`）手动选已审查的工作流 ref，填 `target_sha`、`baseline_sha`、`baseline_image_id`。目标必须属于该 ref 的提交历史。Linux amd64、Node 22 环境从完整目标 SHA 执行 `npm ci`、`npm run prisma:generate`、`npm test`、`npm run build`。成功才上传一个保留 7 天的 artifact。工作流不接触部署认证。桌面 Release 与常规 CI 各自沿用现有流程。
- 在可信 GitHub 运行页确认工作流 ref/提交、结论成功，以及 job 摘要上的目标、基线和镜像 ID 都与本地记录一致。将 **Application tar.gz SHA-256** 记为 `ARCHIVE_SHA256`（GitHub artifact 外层 ZIP 另有自己的散列）。用保存的 Run ID 和仓库名下载至新目录，使用已审查工作流版本的工具重新校验。当前目录保持为包含上述两个 Git 提交的仓库。

   ~~~sh
   set -eu
   DOWNLOAD=$(mktemp -d)
   gh run download "$RUN_ID" --repo "$REPO" --name "dovun-web-$TARGET_SHA" --dir "$DOWNLOAD"
   ARCHIVE="$DOWNLOAD/dovun-web-$TARGET_SHA.tar.gz"
   test "$(find "$DOWNLOAD" -mindepth 1 -maxdepth 1 -print | awk 'END {print NR}')" -eq 1
   python3 -B scripts/server-release-artifact.py verify \
     --target "$TARGET_SHA" --base "$BASE_SHA" --base-image "$BASE_IMAGE_ID" \
     --sha256 "$ARCHIVE_SHA256" "$ARCHIVE"
   ~~~

- 包内只有 server/client 运行产物、两个运行时清单、Prisma schema/迁移、固定的增量 Dockerfile 和带逐文件 SHA-256 的 manifest。包走 GitHub 的仓库可见性，按可能公开对待。禁止放入用户数据、凭据、环境文件、全量源码、`node_modules`、全量 OCI 镜像。工具拒绝非普通条目、重复路径、额外路径、混入的服务端编译文件或前端离线清单文件、SHA 不符和兼容性不符。GitHub 运行记录提供来源依据，包内 manifest 不能单独证明来源。

## 3. Mac 上传，VPS 验证后构建

**以下服务器步骤只在另有线上发布授权且空间门槛通过后执行。** 继续按现行门槛在上传前、构建前、隔离预检前、切换前逐步检查。最近健康回执在同一根盘采用的门槛分别为 690,000、600,000、560,000、450,000 KiB，预检另要求 shm ≥550,000 KiB、RAM 可用 ≥1,250,000 KiB。使用当次复核的门槛和峰值预算，容量增长应相应上调。用有界 `df -Pk` 分别核对暂存、Docker、数据及备份所在文件系统。即使省掉源码归档，只要备份、回滚或 SQLite 快照峰值的余量不足就停在上传前。保持现行发布串行，任何阶段空间或基线变化都暂停。

1. 在已授权的 VPS 会话核对发布根目录 `RELEASE_ROOT`，盘门槛通过后创建当次私有暂存目录。将返回路径记为 `STAGE`。

   ~~~sh
   set -eu
   umask 077
   test "$(df -Pk "$RELEASE_ROOT" | awk 'END {print $4}')" -ge "${UPLOAD_MIN_KIB:?}"
   mktemp -d "$RELEASE_ROOT/.incoming-$TARGET_SHA.XXXXXXXX"
   ~~~

2. 在 Mac 用现有 VPS SSH 配置（`VPS` 为已核对的目标或 SSH 别名）。上传单一包至 `.partial`。中断时用同一包重传到同一路径，两端已装 rsync 时可以复用部分数据。每次只选一条传输命令。

   ~~~sh
   scp "$ARCHIVE" "$VPS:$STAGE/application.tar.gz.partial"
   # 两端已装 rsync，可用同一 SSH 配置续传
   rsync --partial --inplace -e ssh "$ARCHIVE" "$VPS:$STAGE/application.tar.gz.partial"
   ~~~

3. VPS 构建门槛通过后，在同一私有目录执行以下验包块。重新核对正在运行的镜像 ID、revision 和平台。使用本机已经确认的 `ARCHIVE_SHA256`，值来自运行记录。镜像和哈希必须在移动和解包前匹配。解包失败时终止该次构建。

   ~~~sh
   set -eu
   umask 077
   test -d "$STAGE"
   test ! -L "$STAGE"
   test -f "$STAGE/application.tar.gz.partial"
   test ! -L "$STAGE/application.tar.gz.partial"
   test ! -e "$STAGE/context"
   test ! -e "$STAGE/context.partial"
   test ! -e "$STAGE/application.tar.gz.verified"
   test "$(df -Pk "$STAGE" | awk 'END {print $4}')" -ge "${BUILD_MIN_KIB:?}"
   test "$(timeout 10 docker inspect --type container -f '{{.Image}}' work-with-agent)" = "$BASE_IMAGE_ID"
   test "$(timeout 10 docker image inspect -f '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}} {{.Os}}/{{.Architecture}}' "$BASE_IMAGE_ID")" \
     = "$BASE_IMAGE_ID $BASE_SHA linux/amd64"
   printf '%s  %s\n' "$ARCHIVE_SHA256" "$STAGE/application.tar.gz.partial" | sha256sum --strict --check -
   mv "$STAGE/application.tar.gz.partial" "$STAGE/application.tar.gz.verified"
   mkdir "$STAGE/context.partial"
   tar --no-same-owner --no-same-permissions -xzf "$STAGE/application.tar.gz.verified" -C "$STAGE/context.partial"
   mv "$STAGE/context.partial" "$STAGE/context"
   ~~~

4. 使用包验出版本设定 `VERSION`，镜像 revision 仍使用完整 SHA。沿用同一台 VPS 已验证的 legacy builder 和资源限制，传完整的裸十六进制 ID 给 builder，从已有本地层取镜像。缺少本地镜像或 legacy builder 不可用则停。 [Moby legacy builder](https://github.com/moby/moby/blob/v27.5.1/daemon/images/image_builder.go#L184-L224), [镜像名解析](https://github.com/distribution/reference/blob/v0.6.0/normalize.go#L46-L53)

   ~~~sh
   set -eu
   test -d "$STAGE/context"
   NEW_IMAGE="dovun:$VERSION-$(printf '%.7s' "$TARGET_SHA")"
   DOCKER_BUILDKIT=0 timeout 300 docker build --network=none --pull=false --memory=1536m \
     --build-arg "BASE_IMAGE=${BASE_IMAGE_ID#sha256:}" \
     --label "org.opencontainers.image.revision=$TARGET_SHA" \
     --label "org.opencontainers.image.version=$VERSION" \
     --label "app.dovun.baseline.image=$BASE_IMAGE_ID" \
     -t "$NEW_IMAGE" "$STAGE/context"
   ~~~

5. 核对新镜像实际 ID、revision、基线层和构建内资源，再按第 4–6 节的隔离 SQLite 预检、备份、回滚、切换和公网验收步骤继续。切换前再确认运行基线，预检或容量失败继续保留当前线上。回执记录 Actions Run URL、包 SHA-256、目标/基线提交与镜像 ID、磁盘预算及业务验证。暂存包与展开目录只用于本轮构建，日常不留存全量源码。按本轮授权处理自己创建的暂存，历史文件、镜像和备份不在此步骤处理。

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

## 例外路径

- CI 不可用但基线兼容时，单独获批后可在可信 Linux amd64 构建环境按第 2 节的 npm 顺序从干净提交构建，用同一工具 `pack --target … --base … --base-image … <archive>`、记录输出 SHA-256 并 `verify`，以本地构建记录替代 Actions 取证。上传和发布门槛照常。
- 依赖、Node/系统包、原生 ABI、Prisma 生成契约或其他运行基线出现变化时，需要单独批准完整重建。先查清基线，按 `server/Dockerfile` 重新安装运行依赖并构建，确定新运行基线后才可恢复日常薄包。确需沿用旧流程时，才从已审核提交 `git archive` 并走审批指定的传输/构建方法，核对 SHA-256 且按更高的磁盘预算执行。整镜像传输也需明确批准。任一路径均保留生产 compose、隔离 SQLite 预检、备份、回滚和健康验证。

## 双端发布

- 两端发布时分别验收源码、数据和资源。只有同次发布两端时，才要求两端资源与本次产物一致。
- 只部署服务器不会更新本机安装包，不得宣称两端都已更新。本机部分用 `dovun-local-install`。

## 记录

在 `docs/design/dovun/release-<YYYYMMDD>-<短哈希>.md` 记录：发布内容和提交跨度、手册核对、Actions 运行记录、包哈希、基线、磁盘预算和镜像、备份与回滚标签、切换结果、公网验收、验收边界和已知事项（例如磁盘使用率）。格式参照已有的 `release-*.md`。记录里不写密钥、令牌或完整配置。
