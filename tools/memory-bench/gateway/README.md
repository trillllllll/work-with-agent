# memory-bench gateway（手机私有审核入口）

手机通过一条私有、经过认证的加密连接，访问 Mac 上的同一个审核 API。core 不做任何修改：它仍然只监听 `127.0.0.1`，仍然是唯一的写入者，revision 校验、409 和 requestId 幂等都由 core 处理。网关本身不存数据，也没有第二个库。只用 Node 22.13+ 内建模块，没有依赖、网络调用或 telemetry。

```
手机 ──HTTPS(私网 IP)──> gateway  ──HTTP 127.0.0.1──> core（:4317，原样）
        会话 cookie        校验 Host/SNI/Origin，只转发白名单请求头
```

## 安全行为

| 项 | 行为 |
|---|---|
| 默认关闭 | 配置里没有 `enabled: true` 就拒绝启动；示例配置是 `false` |
| 监听 | `listenHost` 必须是具体的 loopback 或私网 IP：RFC1918、100.64/10、`fc00::/7`、`::1`。`0.0.0.0`、`::`、主机名和公网 IP 都会拒绝。来自非私网地址的 TCP 连接在 TLS 握手前就断开 |
| TLS | 只有 HTTPS，最低 TLS 1.2。私钥文件对组或其他用户可读（权限不是 600）时拒绝启动 |
| Host / SNI | Host 必须严格等于 `publicHost:端口`（端口为 443 时可以省略端口），SNI 必须等于 `publicHost`，否则分别返回 403 和 421。absolute-form 请求目标返回 400 |
| 转发头 | 不读取也不转发 `X-Forwarded-*`、`Forwarded`、`X-Real-IP`、`Authorization`。发给 core 的请求只带 `Host: 127.0.0.1:<port>`、`Accept`、`Content-Type` 和 `Content-Length`。core 返回的 `Set-Cookie` 会被丢弃 |
| 认证 | 一次性配对码：10 位，约 50 bit，默认 5 分钟有效，用一次即失效，猜错 5 次作废；每分钟最多 20 次登录请求。登录成功后发 `__Host-mbgw_session` cookie（Secure、HttpOnly、SameSite=Strict、Path=/），默认 8 小时有效。服务端只在内存里保存 token 的 SHA-256。网关重启或在终端输入 `r`，所有会话立即失效 |
| 同源 | 所有非 GET/HEAD 请求（包括登录和 OPTIONS）的 `Origin` 必须严格等于网关源，缺失也会拒绝。带 `Sec-Fetch-Site` 且值不是 `same-origin` 的写请求和 `/api/` 读请求都返回 403。网关不发任何 CORS 头 |
| 未认证 | `/api/*` 返回 401 JSON；页面导航 303 跳到 `/__gw/login`。web 端的 `redirect:'error'` 因此会把 API 失败当作普通 HTTP 错误处理 |
| 泄露面 | 配对码只通过表单 POST 提交，不出现在 URL 里。配对码只打印到交互式终端，stdin 或 stdout 不是 TTY 时 CLI 拒绝运行，所以配对码不会进入重定向输出或日志文件。日志只记录事件名和拒绝原因码，不记录路径、题目 ID、原文、IP、配对码或 token。所有响应都带 `Cache-Control: no-store` |

## Mac 离线时不可用

网关和 core 都运行在 Mac 上，数据也只在 Mac 上。下列情况下，手机都无法审核：

- Mac 睡眠、关机或断网：手机连不上网关，请求超时或连接失败。web 端会显示「无法连接审核服务」，未提交的草稿只留在页面内存中。
- 网关在运行，但 core 没有运行：返回 502 `UPSTREAM_UNAVAILABLE`。core 超时则返回 504。
- 网关重启：所有会话失效，需要重新配对。

不存在云端副本，也没有离线同步，这是有意的设计。审核期间请让 Mac 保持唤醒，例如运行 `caffeinate -i`。

## 真机启用需要的配置（本轮未做）

本轮没有安装或开启任何隧道，没有对外开放端口，也没有使用真实数据。真机启用前需要由人完成并审计以下配置：

1. **私有网络**：Mac 和手机要在同一个只有自己能接入的网络上。推荐使用 WireGuard 类的私有覆盖网络（例如 Tailscale，Mac 会得到一个 100.64/10 地址）。`listenHost` 填这个具体 IP，只在该接口上监听。同一 Wi-Fi 的 192.168.x 也能用，但同一局域网里的其他设备也能连到这个端口，只能依靠认证挡住，不推荐。不要使用任何公网暴露方式（例如 Tailscale Funnel、端口映射或公网反代）。本网关也没有按「前面还有一层本机反代」来设计，不要套在 Tailscale Serve 等反代后面。
2. **名字与证书**：`publicHost` 填手机访问时使用的主机名，例如私网 DNS 名。证书必须覆盖这个名字（SAN）。
   - 推荐做法：自建私有 CA 签发服务器证书，把 CA 描述文件装到 iPhone 上，然后在「设置 → 通用 → 关于本机 → 证书信任设置」里启用完全信任。CA 私钥要离线保存，不要放在仓库里。
   - 也可以使用覆盖网络提供的公开受信证书（例如 `tailscale cert`）。注意：这类证书会把主机名写进公开的证书透明度日志。
   - 私钥要放在仓库之外，并执行 `chmod 600`。本目录的 `.gitignore` 已经排除 `*.pem`、`*.key` 和 `gateway.config.json`，但这只是第二道保险。
3. **配置文件**：复制 `gateway.config.example.json` 到仓库之外，填入 `enabled: true`、`listenHost`、`publicHost`、证书和私钥路径。`upstreamPort` 要与 `core serve --port` 一致。
4. **macOS 防火墙**：首次监听时 macOS 会弹窗询问是否允许 node 接受传入连接，只在上面的私有网络场景下允许。
5. **启动与配对**：

   ```sh
   cd tools/memory-bench/core    && npm run serve
   cd tools/memory-bench/gateway && npm start -- --config /path/outside/repo/gateway.config.json
   ```

   在网关终端按回车生成配对码，手机打开 `https://<publicHost>:<port>/`，在登录页输入配对码。每台设备单独配对，各自持有自己的会话。用完后按 Ctrl+C 关闭网关。

## 测试

```sh
cd tools/memory-bench/gateway
npm test
```

测试需要系统自带的 `openssl` 来生成一次性测试 CA 和 `bench.test` 证书，生成在系统临时目录下，测试结束后删除。测试只使用 `core/fixtures` 的合成数据，所有服务都在 `127.0.0.1` 的随机端口上运行。覆盖的用例：

- 不安全配置拒绝启动：未启用、通配或公网监听、非法 publicHost、私钥权限过宽。
- 凭据：配对码单次有效、过期、猜错作废；会话过期。
- 未认证或伪造的请求拿不到数据：无 cookie、伪造 cookie、Bearer 头、伪造的转发头。
- Host、SNI、absolute-form 请求目标不匹配时拒绝，`X-Forwarded-Host` 不能绕过 Host 校验。
- 登录只接受同源表单。
- 认证后能拿到 core 的同一 API 和 web 页面。
- 持有有效会话时，跨源、跨站、缺少 Origin 的写入和预检都失败，并且审核历史为 0 条。
- 两台客户端编辑同一题：第二个提交返回 409 和最新记录，第一个提交的同 requestId 重试保持幂等，审核历史只有 1 条。
- 登出和会话过期后无法访问。
- 只有白名单请求头会转发到上游。
- core 未运行时返回 502。
- 日志中不含凭据、路径、题目 ID 和原文。
