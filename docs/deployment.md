# Dovun 自托管服务器部署（多端数据同步）

本分支为 0.4.0 候选：只接受 `DOVUN_*`；先盘点并离线迁移旧数据，再更新原 `.env`。独立 0.3.0 过渡分支才保留旧变量回退。仓库地址、Compose 服务名、容器名和现有域名保持不变。本分支发现旧默认库时会停止并要求离线迁移，不静默创建空库；离线改目录见 [迁移手册](dovun-migration.md)。本轮没有实际部署。

Dovun 支持把同一个服务部署到一台常开的机器（VPS/NAS）上，所有设备共用这一份数据：

- 桌面应用切到「连接服务器」模式后，窗口加载的就是服务器页面；
- 手机或任意浏览器直接访问服务器地址，输入访问密钥即可使用；
- 快照机制提供备份、恢复和换机迁移。

数据同步的语义是「唯一数据源」：没有离线编辑，也没有多端冲突合并。网络不通时桌面应用可以随时切回本机模式（数据独立，不与服务器互通）。

## 1. 前置条件

- 一台常开的 Linux 服务器（1 核 1G 起步即可，SQLite 个人数据量很小），已安装 Docker 与 docker compose；
- 一个域名，并添加一条 A 记录指向服务器（下文以 `wwa.example.com` 为例）；
- 服务器上已有 nginx（没有的话 `apt install nginx`；不想用 nginx 也可以用任意反代或 Tailscale 私网直连）。

## 2. 启动容器

```bash
git clone https://github.com/trillllllll/WorkWithAgent.git
cd WorkWithAgent

# 生成本部署的访问密钥（请保存到密码管理器）
openssl rand -base64 32

cat > .env <<'EOF'
DOVUN_OWNER_KEY=把上面生成的密钥粘到这里
DOVUN_PUBLIC_URL=https://wwa.example.com
EOF

docker compose up -d --build
docker compose logs -f   # 看到 "API listening" 即启动成功
```

容器只监听宿主机的 `127.0.0.1:12716`，不会直接暴露公网。数据全部落在 `./data/` 目录（数据库、材料文件、快照）。

## 3. HTTPS 与域名（nginx + Let's Encrypt）

```nginx
# /etc/nginx/sites-available/wwa
server {
    server_name wwa.example.com;
    location / {
        proxy_pass http://127.0.0.1:12716;
        proxy_set_header Host $host;                 # 必须：服务按 Host 校验请求
        proxy_set_header X-Forwarded-Proto $scheme;  # 必须：https 下 cookie 加 Secure
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_http_version 1.1;
        proxy_read_timeout 3600s;                    # 聊天是流式响应
        proxy_buffering off;
        client_max_body_size 2g;                     # 快照恢复上传
    }
}
```

```bash
ln -s /etc/nginx/sites-available/wwa /etc/nginx/sites-enabled/
nginx -t && systemctl reload nginx
apt install certbot python3-certbot-nginx
certbot --nginx -d wwa.example.com
```

境内服务器绑定域名需已完成 ICP 备案；若 443 被阻，可退到非标端口（如 8443，把 `DOVUN_PUBLIC_URL` 改成 `https://wwa.example.com:8443`）或改用 Tailscale 私网访问（`DOVUN_PUBLIC_HTTPS` 设 0 并使用 `http://100.x.x.x` 地址）。

## 4. 客户端接入

- **手机 / 浏览器**：打开 `https://wwa.example.com`，输入访问密钥（`DOVUN_OWNER_KEY`）。会话 7 天有效。
- **桌面应用**：设置 → 服务器 → 「切换工作区模式」→ 连接服务器 → 填入地址。首次安装时启动器也会直接给出这个选项。
- **外部 AI 工具（MCP）**：在服务器的「连接」页面创建连接，生成的配置会直接指向公网地址。

## 5. 老数据上云（已有本地数据的用户）

1. 在旧电脑的桌面应用（本机模式）里：设置 → 备份与恢复 → 下载快照，得到 `wwa-snapshot-*.zip`；
2. 服务器还没有自己的数据库时：把该文件改名为 `seed.zip` 放进 `data/snapshots/`，然后 `docker compose restart`。启动时自动整库导入；
3. 服务器上已经有数据时：用浏览器打开服务器，设置 → 备份与恢复 → 选择这份快照 → 并入此快照。相同 id 留在服务器，快照里多出来的记录补上，服务器独有的记录保留；
4. 桌面应用切到连接服务器模式，全部数据（任务、材料、对话、记忆）随之可见。

新电脑迁移更简单：装桌面应用直接连服务器即可，无需迁移。

## 6. 升级

```bash
git pull
docker compose up -d --build
```

新容器启动时会自动执行数据库迁移。桌面端无需升级（界面永远来自服务器）；只有用到新壳功能（如启动器改动）时才需要重装桌面应用。

## 7. 备份与恢复

- **自动**：容器每天在 `data/snapshots/` 写一份全量快照，保留最近 7 份（`DOVUN_SNAPSHOT_KEEP` 可调）。
- **手动**：设置 → 备份与恢复 → 下载快照（任何模式可用，也是换机迁移包）。
- **并入**：设置 → 备份与恢复 → 选择快照 → 并入此快照。相同 id 保留当前库，缺的记录补上，当前库多出来的记录保留。设置和登录会话不参与。服务不用重启。
- **覆盖**：设置 → 备份与恢复 → 选择快照 → 恢复此快照。恢复前会自动把当前数据先备份一份，然后用快照换掉整库；服务会自动重启生效。
- **灾难恢复**：保管好 `data/` 目录（或最近一次快照 zip）+ `.env` 里的密钥，即可在任何机器重建。

快照 zip 含完整工作数据（含设置表，其中有 API Key），请妥善保管，不要提交进代码仓库。

## 8. 安全模型

- 登录唯一凭据是 `DOVUN_OWNER_KEY`（≥20 字符），校验带时序安全比较；错误 15 分钟内达 10 次会限流。
- 一次性启动凭据（本机模式的启动链接）在服务器模式下**禁用**，不会出现在公网日志里。
- 请求按 Host 白名单（`DOVUN_PUBLIC_URL`/`CLIENT_ORIGIN`）校验，未配置公网地址时全部拒绝。
- 全程 HTTPS（反代终结），会话 cookie 带 `Secure`/`HttpOnly`/`SameSite=Strict`，写操作强制 CSRF。
- 建议的宿主机加固：SSH 密钥登录并禁用密码、防火墙只放行 22/80/443、定期 `apt upgrade`。

## 9. 已知边界

- **离线**：服务器不可达时无法编辑同步数据；桌面端可切回本机模式（独立数据）应急。
- **Agent 接力执行位置**：服务器模式下 CLI agent（codex/claude）在**服务器主机上**执行；服务器未安装这些 CLI 时接力执行不可用。聊天（OpenAI 兼容 API）不受影响。
- **设置与 API Key**：只存在服务器数据库，不会下发给客户端。

## 10. 故障排查

| 症状 | 排查 |
| --- | --- |
| 打不开页面，502 | 容器是否存活（`docker compose ps`）、nginx `proxy_pass` 端口是否 12716 |
| 登录一直「凭据无效」 | 核对 `DOVUN_OWNER_KEY`（compose env 与 `.env`），注意首尾空白 |
| 登录后所有请求 403 HOST_DENIED | nginx 缺 `proxy_set_header Host $host;`，或 `DOVUN_PUBLIC_URL` 与实际访问域名不一致 |
| cookie 登不上（反复回登录页） | HTTPS 未生效或缺 `X-Forwarded-Proto` 头，Secure cookie 被 http 丢弃 |
| 恢复快照后一直转圈 | 查看日志确认容器以退出码 75 重启（`docker compose ps` 短暂 Exited 属预期） |
| 助手回复失败，界面显示诊断编号 | 按下文「按诊断编号查模型调用」检索容器日志 |

### 按诊断编号查模型调用

助手回复失败时，失败的回复框内会显示诊断编号（`mc_` 加 16 位十六进制，例如 `mc_0123456789abcdef`）。每次模型 HTTP 调用结束时，服务往容器标准输出/标准错误写一行 `[model-http]` 开头的 JSON，`callId` 就是这个编号。这些日志走原来的容器日志通道，没有另建采集服务。

```bash
# 在部署目录执行；按编号找到这一次调用
docker compose logs --no-color --since 72h wwa | grep -F 'mc_0123456789abcdef'
# 用该行里的 runId 找同一次请求的全部模型调用（多轮工具之后的每次调用编号都不同）
docker compose logs --no-color --since 72h wwa | grep -F '[model-http]' | grep -F '"runId":"<runId>"'
```

查询时请限定 `--since`，不要无界扫描全部日志。每行包含的字段：

- `callId`、`runId`、`round`（同一次请求里第几轮模型调用）、`purpose`；`phase` 为 `completed`、`http_error`、`network_error`、`stream_error` 或 `aborted`（用户停止或调用方提前结束）。
- `model`、`stream`、`startedAt`、`durationMs`、HTTP `status`。
- `upstreamRequestId`：从 `x-request-id` 等已知响应头取到的上游请求 ID，只保留 6–128 位的字母、数字和 `_.:-`；不符合或匹配常见凭据格式时省略。向模型供应商报障时提供它。
- `upstreamError`：错误体最多读取 16 KB，且最多等待 1 秒。`bodyState` 表示 `json`、`not_json`、`too_large`、`empty` 或 `unreadable`；只有能识别的 JSON 错误格式才从中取 `code`、`type`、`param` 这几个短标识（只记录已知错误标签、短整数错误码和已知请求字段路径），错误说明文字和原始错误体一律不记录。
- `request`：请求结构摘要，只有消息数量、角色顺序（`s`/`u`/`a`/`t`，过长时保留首尾）、工具调用数与工具结果数、未回应的工具调用数、找不到对应调用的工具结果数、工具结果位置是否异常、图片数量、工具定义数量、请求字节数。只在失败时记录。
- `result`：成功时的输出字符数、工具调用数和用量 token 数。

日志不记录对话正文、系统提示、工具参数值或结果、附件、原始错误体或错误说明、完整地址和查询串，也不记录 Authorization、Cookie 或 API Key。

**日志保留由谁控制**：应用本身不轮转、不删除这些日志，保留时长和大小由运行容器的宿主机 Docker 日志驱动决定（`/etc/docker/daemon.json` 的 `log-driver`/`log-opts`，或 Compose 服务的 `logging` 配置），由服务器管理员负责设置。默认 `json-file` 驱动不设 `max-size` 时会一直保留到容器被删除。线上实例改日志配置属于线上运维操作，需要单独授权。
