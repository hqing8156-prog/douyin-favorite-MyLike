# Rust 迁移交接文档（给下一个会话）

> 探针阶段（可行性验证）已全部完成。正式迁移建议**每个里程碑新开会话**，新会话先读本文 + `apps/desktop-rs/README.md`，再按需读源码。

## 1. 已验证的结论（2026-12-30）

保留 React + Folio 前端，用 **Tauri 2 + WebView2** 替换 Electron 外壳并重写主进程，技术上可行：

| 能力 | 结论 | 证据 |
|---|---|---|
| 读取现有 SQLite | ✅ | rusqlite 只读 copy：3.55.0、46 表、works 19459 行、accounts 2 |
| 自定义协议 + Range 流媒体 | ✅ | `http://mylike.localhost/media/...` 206/200/416 字节校验通过 |
| 抖音页面注入 + 页面内请求 | ✅ | 登录后 `profile/self` 200 + `status_code=0`；`favorite` 200、20 条/1.82MB |
| 全部只读接口 | ✅ | likes 3 页 0 重复、listcollection(POST)、folders、folderItems、mixList、mixItems、detail、comments、commentReplies、danmaku，11/11 步、无验证码 |
| 全部写操作 | ✅ | favoriteAdd/Remove、folder create/rename/delete、video move、unlike（每步写后读回校验） |
| 多账号隔离 | ✅ | 两个 `data_directory` 窗口同开，主号/小号 `sec_uid` 不同、Cookie 互不干扰 |
| 超时兜底 | ✅ | Rust 侧墙钟 15s 触发页面 `__mylikeProbeAbort()`；页面内 AbortController 不可靠 |

完整数据见 `spike-report.json`；17 个实测坑见 `README.md`（迁移时逐条对照，不要重复踩）。

## 2. 本机构建环境

```bash
export PATH="/c/Users/zwy0824/.workbuddy/binaries/mingw64/bin:/c/Users/zwy0824/.cargo/bin:$PATH"
```

- Rust 1.101（`x86_64-pc-windows-gnu`，rustup 在 `~/.cargo`、`~/.rustup`，crates 镜像 rsproxy 已配在 `~/.cargo/config.toml`）
- MinGW/MSYS2 运行库在 `~/.workbuddy/binaries/mingw64`（gcc/dlltool/windres/crt/headers）
- GNU 工具链只用于探针；**正式版应换 MSVC 工具链**（未安装）
- agent 受限会话跑探针需 `MYLIKE_SPIKE_NO_SANDBOX=1`；正常桌面会话不需要
- 测试账号 profile：主号 `%APPDATA%\mylike-rs-spike\profiles\douyin-probe`，小号 `douyin-probe-2`（均已持久化，自动模式直接可用）

## 3. 迁移时必须带上的硬约束（来自探针）

1. Tauri 命令里创建窗口必须 `async`；主窗口在 `setup` 里 `tauri::async_runtime::spawn` 异步建，不能同步 build。
2. WebView2 的 ExecuteScript **不 await Promise** → 统一用「同步返回 started + 写 `window.__x` + Rust 轮询 `eval_with_callback`」。
3. 超时/重试必须在 Rust 侧做墙钟控制 + 重试；不能只信页面内 AbortController。
4. 超过 2^53 的 id（`collects_id`、部分 aweme id）必须用 `*_str` 字段/字符串传输，Rust 反序列化用 `serde_json::Value`/字符串，不能走 `u64→f64`。
5. 写操作返回 `status_code=0` 不代表生效：必须写后读回轮询校验（收藏动作存在静默限流）。
6. 收藏夹改名有 ~30s 冷却（3002184）；`collects/maintain` action：0 改名 / 1 新建 / 2 删除；敏感词返回 3009006。
7. 同一 WebView2 `data_directory` 不能被两个进程同时打开（`0x8007139F`）→ 需要单实例锁。
8. 风控判定不要用宽泛 `[class*="captcha"]` 选择器（页面有常驻隐藏元素），按 `page-state.ts` 的可见性+控件特征复刻。
9. 自定义协议在 Windows 是 `http://<scheme>.localhost`；带 Range 需 OPTIONS 预检 + CORS 头。
10. WebView2 UA 带 `Edg/159`（Electron 无）；登录后读接口正常，但长时间分页/写操作风控触发率未做压力测试。

## 4. 源码盘点（`apps/desktop/`）

- `src/main`：约 2.6 万行 TS（`application.ts` 4800、`storage/favorites.ts` 2903、`storage/database.ts` 2367、`favorite-actions.ts` 2159、`douyin/engine.ts` 等）
- `src/renderer/src`：约 2.9 万行 React；`src/renderer/public/folio`：约 4.4 万行阅读器 JS（保留，不动）
- `src/shared/contracts.ts`：1475 行 zod 协议；渲染层 180 处 `window.mylike.invoke` 调用点
- `src/preload/index.ts`：唯一桥（`invoke(command, input)`）；`src/shared/channels.ts`：IPC 通道与事件名
- 测试：`tests/unit` 45 个 vitest 文件、`tests/e2e` 5 个 Playwright；34 个单测直接引用 `src/main`，**不能直接当 Rust 验收基准**，需先分出纯逻辑测试

## 5. 建议的会话切分（一会话一交付物）

| 会话 | 范围 | 交付物 | 依赖 |
|---|---|---|---|
| S1 评估与协议对齐 | 读 `index.ts` 命令分发、`renderer/src/api.ts`、`contracts.ts`，梳理模块边界、180 处调用归类、测试资产清单 | `docs/rust-migration/command-map.md`、模块边界与里程碑拆分、可复用单测清单 | 无 |
| S2 storage 层 | `rusqlite` 打开现有库（WAL/只读检查、schema/migration 策略），移植 `storage/*.ts` 优先 `database.ts`/`favorites.ts` 查询面 | `crates/storage` + 可跑单测 | S1 协议 |
| S3 douyin engine | 窗口/账号/profile 管理、页面脚本模板、请求编排（Rust 侧超时/重试/风控判定）、响应解析（serde） | `crates/engine`，对 `#3` 约束逐条实现 | S1 |
| S4 services | AI 分类、转写（SenseVoice/sherpa）、下载、维护任务、更新 | 对应 crate + 原生绑定验证 | S2/S3 |
| S5 shell + 打包 | Tauri 壳、`window.mylike.invoke` → Tauri invoke 适配层、`printToPDF`/Cookie 事件/进程崩溃监控（webview2-com）、单实例锁、MSVC 工具链、NSIS/便携、自动更新、**登录态重新扫码引导** | 可安装包 + e2e | S2–S4 |

## 6. 新会话开场提示词（示例）

```
继续 MyLike 的 Rust 迁移，本次只做 S2（storage 层）。
先读 apps/desktop-rs/MIGRATION.md、apps/desktop-rs/README.md、.workbuddy/memory/2026-12-30.md。
目标：……（写具体交付物与验收标准）
```

## 7. 尚未决策 / 风险

- 正式构建工具链：MSVC（需装 VS Build Tools）vs 继续 GNU；体积目标未定
- 迁移策略：一次性替换外壳 vs 新旧并存灰度
- 登录态无法从 Electron Chromium 迁移到 WebView2，所有用户需重新扫码（需产品化提示）
- 失去合并上游的能力（近 90 天 93 次提交）
- 长时间分页（10~20 页）与高频写操作的风控触发率未压测
