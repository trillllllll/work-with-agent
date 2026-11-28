---
name: dovun-local-install
description: Build the Dovun macOS app and overwrite-install it to /Applications/Dovun.app with full data backup and verification. Use when 用户要求本机打包、构建 DMG、覆盖安装、升级本机 Dovun 或双端发布中的桌面端。Does not deploy the server (see dovun-server-release) and does not open the app unless asked.
---

# Dovun 本机打包与覆盖安装

只执行用户授权的范围：只打包不等于授权安装。已授权的步骤连续完成，不重复确认。

## 应用身份

- 安装路径 `/Applications/Dovun.app`，标识 `app.dovun.desktop`，主程序 `Contents/MacOS/dovun`，本机服务 `127.0.0.1:47317`。
- 默认数据目录 `~/Library/Application Support/dovun/`，数据库 `dovun.db`。有 `DOVUN_DATA_DIR` 等覆盖项时，先核对实际进程与有效配置，再备份实际目录。
- 浏览器状态在 `~/Library/WebKit/app.dovun.desktop/`、`~/Library/Application Support/app.dovun.desktop/` 等已有位置，只备份，不清空或改写。
- 版本看 `package.json` 和 `desktop/src-tauri/tauri.conf.json`，不要用历史候选的标识代替。
- 开发服务是另一套（Vite `127.0.0.1:5176`、API `127.0.0.1:3016`），不能拿开发服务冒充桌面安装验收。关窗口是隐藏，Command-Q 才退出。
- 普通覆盖安装不重做数据迁移，不改同步或自动化开关。

## 1. 发布前检查

1. 核对实际分支、提交短哈希和工作区状态，记下本次提交。不能只凭版本号判断是否更新。
2. 用 `dovun-app-knowledge` 确认目标提交的手册与本次功能一致，没跟上就先补齐并提交。
3. 完成相关测试和代码复核（至少 `npm test`，界面改动跑受影响的 e2e，见 `dovun-e2e-sync`）。
4. 构建只能包含已提交源码。工作区有会进入构建的未跟踪文件时，先列清单临时移到 `/tmp` 下，构建后原样还原；或在干净 worktree 里构建。

## 2. 打包

macOS Apple Silicon。组装脚本要求 Node ≥ 22，并往包里放 Node 22.13.0。本机 Volta 默认是 16，不能直接用。

```bash
export PATH="/Users/byc/.volta/tools/image/node/22.13.0/bin:/Users/byc/.cargo/bin:$PATH"
cd /Users/byc/WorkSpace/work-with-agent
npm run desktop:build > /tmp/dovun-desktop-build.log 2>&1
build_rc=$?
echo "EXIT:$build_rc" >> /tmp/dovun-desktop-build.log
```

- 干净 worktree 或新装依赖的目录里，先执行 `npm run prisma:generate -w server`。缺了 Prisma 客户端，服务端 `tsc` 会成片报 TS7006。
- zsh 里 `status` 是只读变量。脚本里不要写 `status=$?`，否则后半段整段跳过。
- 成功标准：日志里有 `Finished 2 bundles`，并且 `EXIT:0`。
- 产物：应用 `desktop/src-tauri/target/release/bundle/macos/Dovun.app`，DMG `desktop/src-tauri/target/release/bundle/dmg/Dovun_<版本>_aarch64.dmg`。
- 签名身份是临时的 `"-"`。
- 可选：`npm run desktop:smoke` 冒烟本机模式和服务器模式。

用户只要求打包时到这里停，报告产物路径和 DMG 的 sha256。

## 3. 覆盖安装

只替换 `/Applications/Dovun.app`。先备份旧应用，再整包删掉并复制新包，不要往旧包上 `ditto` 合并。

1. **退出应用**：确认没有正在执行的任务后，运行中时执行 `osascript -e 'tell application id "app.dovun.desktop" to quit'`。仍有残留时，先用 `ps` 核对 PID 的完整路径确实是 `/Applications/Dovun.app/Contents/MacOS/dovun`，再终止该 PID。不要按同名 `dovun` 批量杀进程，也不要 `pkill -f` 含应用路径的命令。
2. **确认端口空闲**：`lsof -nP -iTCP:47317 -sTCP:LISTEN` 应为空。仍有服务时查明所属进程，不能为了安装停掉另一套应用。
3. **备份**：`npm run backup:local -- --commit <本次提交短哈希>`。
   - 它在 Dovun 未退出或 47317 仍有监听时会拒绝。
   - 备份放到 `~/WorkSpace/.backups/dovun-local/<YYYYMMDD-HHMMSS>-<提交短哈希>/`：数据目录复制到 `data/`（排除数据目录下的 `backups/`），连同 `dovun.db` 及已有的 `-wal`、`-shm`、`-journal`（保留原文件名和同目录关系）、浏览器状态、偏好和旧应用 `Dovun-before.zip`，并在 `manifest.json` 记下大小和 sha256。
   - 有 `DOVUN_DATA_DIR` 覆盖时加 `--data-dir <实际目录>`。
   - 不要往数据目录里或 `dovun-release-backups/` 写备份。
4. **替换**：确认新包 `Info.plist` 的 `CFBundleIdentifier` 是 `app.dovun.desktop`、备份完整后：
   ```bash
   rm -rf "/Applications/Dovun.app"
   ditto desktop/src-tauri/target/release/bundle/macos/Dovun.app /Applications/Dovun.app
   ```
5. **核对安装包**（启动前）：
   - 全部文件和链接与构建产物一致；`codesign --verify --deep --strict` 通过。
   - `Info.plist` 标识、版本、主程序与预期一致。
   - 包内 `Contents/Resources/client/index.html` 引用的 `assets/index-*.js`、`assets/index-*.css` 与本次构建一致。
   - 应用功能知识进了产物（方法见 `dovun-app-knowledge`）。
   - `npm run backup:local -- --verify <备份目录>` 重新核对数据库及偏好，安装前后大小和 sha256 必须一致。不要改服务器库。
   - 安装失败时保留备份和原数据，报告后再决定回退。
6. **收尾**：
   - 删除构建目录中的重复 `.app`，保留 DMG。本机只保留一个可运行的 Dovun。
   - 检查 `bundle/` 下的历史版本子目录。发现旧候选先核对身份、归档，再清理对应可运行副本。不盲删其他应用或数据。
   - `npm run backup:prune -- --apply`，只保留 `dovun-local/` 下最近 3 份备份。
   - 用户没要求打开时，Dovun 保持关闭，47317 无监听。

## 只覆盖原有连接

再安装时只覆盖原来的那一条，不要新建第二条：

- 宿主里已经有名为 `work_with_agent` 的 MCP 时，覆盖这一条配置。不要再执行 `grok mcp add`、`claude mcp add` 或等价命令新增。
- 应用里同一个宿主已经有连接时，更新那条连接。
- 发现刚多出来的新连接或新 MCP 条目，删掉新的，留下原来那条。

## 报告与记录

告诉用户：提交短哈希、版本、DMG 路径和 sha256、备份目录、`--verify` 结果、前端资源文件名、应用是否保持关闭。只改壳或启动器时只需重装桌面；只装了桌面不等于服务器已更新。

双端发布或用户要求留档时，在 `docs/design/dovun/release-<YYYYMMDD>-<短哈希>.md` 记录发布内容、构建、安装和验收边界，格式参照已有的 `release-*.md`。记录里不写凭据。
