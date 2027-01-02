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
- GNU 工具链只用于探针；**正式版已固定 MSVC**（`rust-toolchain.toml`，S5b-1 起 shell 与 crates 都用它构建）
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
| S1 评估与协议对齐 | 读 `index.ts` 命令分发、`renderer/src/api.ts`、`contracts.ts`，梳理模块边界、180 处调用归类、测试资产清单 | ✅ 已完成（2026-12-30）：`docs/rust-migration/command-map.md`、`module-boundaries.md`、`test-inventory.md` | 无 |
| S2 storage 层 | `rusqlite` 打开现有库（WAL/只读检查、schema/migration 策略），移植 `storage/*.ts` 优先 `database.ts`/`favorites.ts` 查询面 | ✅ 完成（2026-12-30）：`crates/core` + `crates/storage`，**137/137** 方法（查询/读面/收藏写面与任务/采集/取消点赞/播放队列/偏好/运行时事件/snapshot/removeAccount）、schema 1..30、备份与脱敏、启动恢复（含中断 runtime event）；core 8 + storage 10 + write_surface 5 测试；两套 TS↔Rust oracle：读面 86 步 84 一致（2 步中文拼音排序）、**写面 168 步 0 差异**；真实库打开 `version=30 accounts=2 queryTotal=6588`；详见 `docs/rust-migration/s2-handoff.md` | S1 协议 |
| S3 douyin engine | 窗口/账号/profile 管理、页面脚本模板、请求编排（Rust 侧超时/重试/风控判定）、响应解析（serde） | ✅ 完成（2026-12-30）：新增 `crates/douyin`（package `mylike-douyin`）：① 纯逻辑（parse/response-policy/response-summary/page-state/mix-link/page-request/recovery/authentication）逐字段对齐 TS，**300 步 TS↔Rust oracle diffs=0**（含 >2^53 id），page-request JS 行为对拍 20 场景×2 实现通过，翻译 `parse`/`response-policy`/`authentication`/`recovery` 断言（69 个 douyin 测试）；② `Engine` trait + `DouyinEngine`（每账号独立 profile/窗口/host 槽位、Rust 墙钟 15s→`__mylikeAbort`、重试 1 次、`started`+`window.__mylike`+500ms 轮询、验证码 watcher、RecoveryGate、author 白名单）+ `FakeHost` 单测 17 个；③ 真实 WebView2 冒烟（`feature=webview` + `examples/webview_smoke.rs`，复用探针 profile）：主号 11/11 只读接口 + 双账号隔离通过，小号收藏夹建/删读回校验 + 收藏/取消收藏读回校验通过（重复立即复跑遇平台风控，属预期）；R4 结论：页面内 fetch 签名 CDN 封面被 CORS/鉴权拒绝，S4 应走 WebView2 CookieManager 导出 Cookie + reqwest（`fetch_bytes` 接口保留兜底）；交接文档 `docs/rust-migration/s3-handoff.md`（Engine trait/API、FakeHost、Runtime event、profile 布局、已知限制） | S1/S2 |
| S4 services | 业务 service 层（收藏夹写回/采集/取消点赞/收藏同步/缓存/本地媒体/健康/维护/账号）+ trait 边界 + 写后读回 | ✅ **S4 + S4.5 完成（2026-12-30）**：新增 `crates/services`（package `mylike-services`）：Step 0 骨架与窄 trait、`TaskRegistry`+`CancelToken`、`write_and_verify`（8×600ms）；Step 1 cover-cache/media-cache/local-covers/local-media/article-export/health/log-file/maintenance/accounts；Step 2 collection/unlike/favorites；Step 3 favorite-actions（含 `collects_id_str` 大整数、action 0/1/2、3002184 冷却、写后读回、抽屉导入/合集列表/批量导入）；**Step 4 transcription + transcription-reconcile（1450 行纯逻辑，51 条 TS 断言全过）、sense-voice-model、folio-resources + zip、R6 trait 隔离（`Transcriber`/`OcrEngine`/`MediaProber`/`AudioExtractor`/`SubtitleExtractor`/`FrameExtractor`/`ProcessRunner` + ffmpeg/sherpa-onnx/OCR 子进程适配器与降级边界）；Step 5 download（`downloadVideo`/`downloadWork` + `shared/download`）、update-check/update-install**。`cargo test -p mylike-core -p mylike-storage -p mylike-douyin -p mylike-services` = 11 + 15 + 69 + **199** 全过。**R7 已解决**：`crates/core/src/pinyin.rs` + `assets/pinyin-han.txt`（pinyin-pro 逐字对齐，20 937 条），`storage::title_sort_key` 改为委托，S2 读面 oracle **86/86 diffs=0**（原 84/86）、写面 168/168 diffs=0。**未完成**：`ai-classifier`、`video-transcription` 编排 + `subtitle-ocr-pool`、`Application` 纯业务下沉（application-recovery / cover-precache）、`printToPDF` 仅留 `PdfPrinter` trait。详见 `docs/rust-migration/s4-handoff.md` | S2/S3 |
| S5 shell + 打包 | Tauri 壳、`window.mylike.invoke` → Tauri invoke 适配层、`printToPDF`/Cookie 事件/进程崩溃监控（webview2-com）、单实例锁、MSVC 工具链、NSIS/便携、自动更新、**登录态重新扫码引导** | 🟡 **S5a 完成（2026-12-31）**：`crates/app`（package `mylike-app`，**不引入 Tauri**）交付 `AppState`（任务注册表 / 闸门 / `epoch` / `libraryRevision` / activeAccount 缓存）+ `dispatch(command, Value) -> Result<Value, CommandError>` 覆盖 **133/133** 条命令 + `snapshot()`（36 字段恒定）+ 入口顺序（白名单 `INVALID_COMMAND` → zod 等价校验 `INVALID_INPUT` → 下载 4 条特判 → 闸门 `CLOSING`/`allowAttention`/`accountAction` 7 条只读/`unlike.running` 35 条 → `{ok,data}`/`publicError`）；`Application` 纯业务下沉（application-recovery 检查点/任务状态 + cover-precache 调度）；进度事件组装（`UpdateDownloadProgress` / `SenseVoiceDownloadProgress` / `FolioDownloadProgress` / `DrawerImportProgress` + `DOWNLOAD_PROGRESS` / `TRANSCRIPTION_PROGRESS` / `DRAWER_IMPORT_PROGRESS`）；6 条未移植命令答 `NOT_IMPLEMENTED` 而非 `INVALID_COMMAND`；14 个无渲染层调用点的命令保留契约。`cargo test -p mylike-app` = **74** 全绿（含 `snapshot()` 全字段契约测试，补上 test-inventory §4 缺口 2）。详见 `docs/rust-migration/s5-handoff.md`。**S5b-1 完成（2026-12-31）**：`src-tauri`（package `mylike-desktop`，bin `MyLike`）交付 3 个命令（`mylike_invoke` / `mylike_window_control` / `mylike_quit_ready`）、`window.mylike` 注入（11 方法 / 12 通道）、`mylike://` 的 ui / folio / cover / media / local（Range + OPTIONS + CORS + 路径穿越）、端口实现、来源校验 FORBIDDEN、命名 mutex 单实例锁、退出握手、顶栏可见性、缩放快捷键；验收 = headless 启动 + 113 个协议请求（112×200）+ `snapshot`/`query` 等只读命令全 `ok=true` + WM_CLOSE 优雅退出（握手 → `close()` → 保存 windowState → exit 0）+ 第二实例立刻退出并唤醒主窗口；五个 crate 测试 11 + 15 + 69 + 199 + 74 全绿。**S5b-2 部分完成（2026-12-31）**：tauri-cli 2.13.1、MSVC release、NSIS 安装器（6.9 MiB）与便携版（27.3 MiB）已生成；staging 排除 folio/main；自动更新检查/下载安装/便携清理、printToPDF、按 URL Cookie 导出、进程崩溃监控、重新扫码提示、本地视频按需封面、Tauri headless 冒烟已落盘。**S5b-3 主要交付（2026-12-31）**：media/local 改为 WebView2 COM 文件 IStream，512 MiB Range/字节/内存与真实 H.264 播放/seek 通过；P0-A 私有 WebMessage + 子 frame 原生拒绝通过，但同源 `top.mylike` 跨 Realm 残留仍在；真实账号健康、单轮采集、收藏夹云端写后读回、本地封面、已安装 Folio 通过；真实更新检查通过但最新仍为 2.3.2，下载安装阻塞；物理键盘有一次通过、自动重跑焦点不稳定。五 crate **11 + 15 + 69 + 200 + 76**、desktop 6 条测试与 check/build 全绿。**S5b-4 完成（2026-12-31）**：Folio 改为独立 origin `http://folio.mylike.localhost`，同源跨 Realm `top.mylike` 真实回归 `BLOCKED:SecurityError`，Folio localStorage/IndexedDB 与阅读器资源保留；最终 MSVC release/NSIS/便携产物已重建（安装器 7,240,432 字节、便携 28,466,688 字节），打包版协议/查询/旧库/PDF/WM_CLOSE/stream/frame/local-media/folio/update 冒烟全通过；物理键盘 Ctrl+=/-/0 已通过；真实更新 latest 仍为 2.3.2，安装闭环阻塞。五 crate **11 + 15 + 69 + 200 + 76**、desktop **9** 条测试全绿。详见 `docs/rust-migration/s5b-handoff.md` §17 | S2–S4 |

## 6. 新会话开场提示词（S5 发布收口，原 S5b-4，主 Agent 编排）

> S5b-4 只是 S5 的最后收口，不是新的大里程碑；通过后默认关闭 S5，不默认续 S5b-5。下一会话直接复制下面提示词。§6.1 的 S5b-2 提示词仅作历史存档，不要再次执行。

> ✅ **S5b-4 已完成（2026-12-31）**：同源跨 Realm P0-A 已用 Folio 独立 origin 收口；最终 MSVC release/NSIS/便携产物已重建并通过打包版全量冒烟；物理键盘缩放已通过；在线更新安装因真实 latest 仍为 2.3.2 而保持阻塞。完整证据见 `docs/rust-migration/s5b-handoff.md` §17。**下方提示词仅作历史存档，不要再次执行**；后续只处理 §17.5 剩余发布事项。

```
继续 MyLike 的 Rust 迁移，本次做 S5 发布收口（原 S5b-4）；S1–S5a、S5b-1、S5b-2、S5b-3 已交付，S5b-2 为部分完成。
你是主 Agent：负责拆任务、派子 Agent、审阅 diff、跑总回归和最终收口，不要亲自包办全部实现。
先读：
1. apps/desktop-rs/MIGRATION.md §3/§5/§6/§7
2. apps/desktop-rs/README.md「S5b-3 验收」
3. docs/rust-migration/s5b-handoff.md §15（重点 §15.2 同源跨 Realm 残留、§15.4 产物未重建）
4. docs/rust-migration/command-map.md §1.5/§2.6/§6
5. docs/rust-migration/module-boundaries.md §4.5/§4.6
6. docs/rust-migration/test-inventory.md §1.5
7. .workbuddy/memory/2026-12-31.md 最后一节

当前基线：
- cargo test -p mylike-core -p mylike-storage -p mylike-douyin -p mylike-services -p mylike-app
  = 11 + 15 + 69 + 200 + 76，全绿，不得回退。
- cargo test/check/build -p mylike-desktop 通过；desktop 6 条原生/IStream/鉴权测试全绿。
- stream/frame/local-media/folio/update/tauri 冒烟通过；真实账号健康、单轮采集、收藏夹云端写后读回通过。
- 现有 D:/cargo-target/mylike-desktop-rs/release/bundle 下的 NSIS/便携产物仍是 S5b-2 旧产物，不包含 S5b-3 改动。

子 Agent 分工（一会话一个可验收交付物）：
- 子 Agent A｜安全隔离：只负责同源跨 Realm P0-A 残留的方案、实现与真实 iframe 回归；不碰打包与发布文档。
- 子 Agent B｜发布产物：在 A 合并后，用当前代码重建 MSVC release/NSIS/便携并跑打包版冒烟；不重新设计安全方案。
- 子 Agent C｜验收与收口：负责真实更新安装（有条件）、物理键盘交互验收、发布策略结论和文档汇总；可与 A 并行做只读核查，最终文档必须等 A/B 结果后由主 Agent 合并。
- 主 Agent：先派 A；审阅 A 的代码与回归并跑五 crate/desktop 基线；再派 B；B 通过后派 C 做最终验收与文档。禁止多个子 Agent 同时修改同一文件。

本次执行顺序：
1. 【最高优先｜子 Agent A】收口同源跨 Realm 的 P0-A 残留。
   现状：子 frame 的原生 WebMessage 已被拒绝，但同源 Folio iframe 仍可调用 window.top.mylike.invoke，调用发生在顶层 Realm，WebView2 无法从消息本身识别原始 caller。
   优先评估并实现最小安全方案：Folio iframe sandbox（谨慎处理 allow-same-origin/allow-scripts）、独立 origin，或独立 WebView + 窄桥；必须保留 Folio 阅读器功能。
   补真实回归：在 Folio iframe Realm 直接调用 window.top.mylike.invoke，必须被拒绝；主 frame 正常调用必须成功。若两轮内无法安全定论，明确记录发布阻断与残留风险，不要用脚本毒化冒充彻底解决。
2. 【发布阻断｜子 Agent B】用当前代码重新生成 MSVC release、NSIS 安装器和便携版，确认产物时间/哈希已更新；对打包版复跑协议、查询、旧库兼容、PDF、WM_CLOSE、stream/frame/local-media/folio/update 冒烟。不要复用旧 bundle。
3. 【条件验收｜子 Agent C】在线更新安装闭环。
   仅在 GitHub 存在真实高于 2.3.2 的 release 时执行 checkUpdate → downloadUpdate → 退出 → 拉起新版本 → 清理旧便携/安装残留；若最新仍是 2.3.2，如实标记阻塞，不能用本地假 release 冒充真实更新。
4. 【交互验收｜子 Agent C】在可见桌面复跑物理键盘 Ctrl+= / Ctrl+- / Ctrl+0，记录实际缩放与持久化结果；自动脚本受窗口焦点影响时不要反复消耗预算，保留一次可靠交互证据即可。
5. 【发布决策｜主 Agent + 子 Agent C】明确“一次性替换外壳” vs “新旧并存灰度”的最终策略，并写入 MIGRATION §7；若仍未定，保留为发布前决策项。

约束：
- 不重做已落盘的原生 IStream、自动更新、PDF、Cookie、崩溃监控、登录引导、本地封面和既有冒烟脚本。
- apps/desktop 的 TS 只允许已改的 3 处（index.html CSP、CoverImage.tsx、CabinetsPage.tsx），不再新增。
- 写操作继续走 services 写后读回；不做真实账号高频写/长分页压测。
- 工具链固定 stable-x86_64-pc-windows-msvc；CARGO_TARGET_DIR=D:/cargo-target/mylike-desktop-rs；CARGO_BUILD_JOBS=2。
- PATH 加 MSVC bin、Windows SDK bin、~/.cargo/bin；proc-macro 链接还需 mingw64/bin；INCLUDE/LIB 手动设置，不调用 vcvars64.bat。
- reqwest 保持 rustls-no-provider + ring；Cargo.lock 不新增 tauri-plugin。
- package.mjs 必须从 src-tauri 调用 Tauri CLI；staging 必须排除 out/renderer/folio 与 out/main。
- 每完成一组跑五 crate 测试基线和 desktop check/build，并更新 s5b-handoff、MIGRATION §5/§6/§7、README 与当日日志。

交付物：
- 同源跨 Realm 残留的安全结论与回归证据（已解决或明确发布阻断）。
- 包含 S5b-3 改动的新 release/NSIS/便携产物及打包版冒烟结果。
- 真实更新安装证据或明确阻塞原因。
- 物理键盘交互验收记录、发布策略结论、更新后的交接文档与当日日志。

收口规则：
- A/B/C 全部通过后，S5 关闭；不自动创建 S5b-5。
- 若 A 仍是发布阻断，只记录阻断与后续方案，不把整轮无限延长。
- S4 曾延期的 ai-classifier、video-transcription 编排、subtitle-ocr-pool 属于独立后续能力，不阻塞 S5 收口；是否要做由产品优先级另开 S6，不在本轮默认范围。
```

### 6.1 历史 S5b-2 提示词（仅存档，勿执行）

```
继续 MyLike 的 Rust 迁移，本次做 S5b-2（src-tauri 打包与收尾）；S5a、S5b-1 已交付。
先读 apps/desktop-rs/MIGRATION.md、apps/desktop-rs/README.md（17 个坑 +「S5b 壳构建与验收」）、
docs/rust-migration/s5b-handoff.md（S5b-1 落点、§11 已知偏差 11 条、§12 S5b-2 待办）、
docs/rust-migration/s5-handoff.md（AppState/dispatch、闸门、snapshot、未接入命令、8 条偏差）、
docs/rust-migration/s4-handoff.md §3（update / sense-voice / folio 命令映射）、
docs/rust-migration/s3-handoff.md、docs/rust-migration/s2-handoff.md §5、
docs/rust-migration/command-map.md §1.5/§2/§6、docs/rust-migration/module-boundaries.md §4.5/§4.6、
docs/rust-migration/test-inventory.md §1.5（5 个 Playwright spec 的语义清单）。
现状：S1–S4.5、S5a、S5b-1 完成；cargo test -p mylike-core -p mylike-storage -p mylike-douyin -p mylike-services -p mylike-app
= 11 + 15 + 69 + 199 + 74 全绿。S5b-1 的壳已能 headless 启动、跑只读命令、优雅退出、单实例唤醒。
上一轮 S5b-2 已开工（14:06–14:14，被停下换模型）：src-tauri/src/pdf.rs（7.8KB，printToPDF 初稿）、
tauri.bundle.conf.json、src-tauri/Cargo.toml、ports.rs（24KB）、shell.rs、protocol.rs、main.rs、crates/app/src/handlers_system.rs
已落盘；cargo check -p mylike-desktop 通过（仅 2 个未用告警：ports.rs 的 safe_media_url 导入、shell.rs 的 raw_http 字段）。
开工先确认这些已写到哪、还缺什么，**不要重做已落盘且能编译的部分**。

**整个会话的执行顺序（先做 1，做完再做 2，不要倒过来）：**
1. **P0（review findings A→B→C，三条阻断）**——先收口这三条，再动范围 1–9；
2. **P1（review findings D，七条行为漂移）**——同样在范围 1–9 之前修掉（10 分钟内可完成）；
3. **下面「本次范围 1–9」**——S5b-2 的主体（E 的 5 条已落在范围 1/5/7/9 里，不重复列）；
4. **F（更新 s5b-handoff 过期偏差）→ 文档收尾**。
每完成一步跑一次 5 个 crate 测试基线：cargo test -p mylike-core -p mylike-storage -p mylike-douyin -p mylike-services -p mylike-app，不得回退 11+15+69+199+74。

本次范围（S5b-2，一轮一交付物；预算不够时保 1/2，3–8 如实写进交接；**在 P0/P1 之后做**）：
1. 打包：装 tauri-cli；MSVC 正式构建（体积先记录现状，不强行定目标）；
   NSIS 安装器 + 便携版（PORTABLE_EXECUTABLE_DIR/FILE 语义、Uninstall MyLike.exe 判定）；
   **staging 目录必须排除 out/renderer/folio 与 out/main**，否则 bundled_folio 恒真、下载的阅读器永远不生效。
2. 自动更新闭环：打包版启动 4s 后静默 checkUpdate、download_update_asset → install_update_file（CmdLauncher）、
   启动时 cleanup_old_portable_executables（旧便携 exe 清理）。
3. printToPDF：webview2-com 0.39.1 的 PrintToPdfAsync 填进 PdfPrinter（现在 UnportedPdfPrinter 答 NOT_IMPLEMENTED）。
4. CookieManager：用 webview2-com 导出 Cookie，账号窗口关闭后仍能取 Cookie（现在只来自已打开窗口）。
5. media / local 的 Range 响应改流式（现在整体缓冲，大视频吃内存）；本地视频封面抽帧（local/cover/<id> 现在 404）。
6. 进程崩溃监控。
7. 登录态无法从 Electron Chromium 迁移 → 重新扫码引导产品化（所有账号）。
8. 5 个 Playwright spec 语义改写为 Tauri 冒烟（MYLIKE_HEADLESS=1）。
9. 真实账号跑一轮：登录、采集、收藏写回、封面/媒体/本地文件播放、Folio 阅读器（含已安装 folio 目录）。
约束：MIGRATION.md §3 十条硬约束；apps/desktop 的 TS 只豁免已改的 3 处（index.html CSP、CoverImage.tsx、
CabinetsPage.tsx），不再新增；写操作全部走 services 的写后读回；不做真实账号高频写/长分页压测。

已知坑（上一轮踩过，按此执行，不要重新推导）：
1. 工具链已固定 MSVC：apps/desktop-rs/rust-toolchain.toml = stable-x86_64-pc-windows-msvc；
   链接器报 LNK1181 时手动设 INCLUDE/LIB（MSVC 在 D:/VS2022/BuildTools，MSVC 14.44.35207，
   Windows SDK 10.0.26100.0），或在 vcvars64.bat 环境里跑（沙箱会拦 reg.exe，能手动设就别调 vcvars）。
2. **C 盘只剩约 1.7 GB**：CARGO_TARGET_DIR 必须指到 D 盘（如 D:/cargo-target/mylike-desktop-rs），
   否则 link 报 os error 112；apps/desktop-rs/target 还有 16.6 GB 未清理。
3. tauri-cli 未安装，NSIS / 便携打包必需它。
4. reqwest 已改 rustls-no-provider + ring（crates/services/Cargo.toml + http.rs），本机无 NASM/cmake；
   如遇 aws-lc-sys 需要 AWS_LC_SYS_NO_ASM=1。
5. Windows 自定义协议真实形态是 http://mylike.localhost/<host>/<path>；wry 交给 handler 的是
   mylike://localhost/<host>/<path>（真实 host 是第一段路径）。
6. Folio 桥不在 TS 豁免内，壳在 serve folio/js/mylike-bridge.js 时改写 3 个字面量；改写命中数为 0 会打 stderr 警告。
7. Cargo.lock 里 tauri-plugin 数量为 0：单实例锁、剪贴板、目录选择都是 windows crate 手写，不要新增插件依赖。
8. packaged = !tauri::is_dev()（只有 tauri build / custom-protocol 算 packaged）。
9. Vite 重建会清空 out/renderer/folio（472 个文件），会被批量删除守卫拦截；用 s5b-handoff §9 的临时配置原地构建后删掉。
10. 主窗口 WebView2 profile 在 user_data/webview-ui（不是 Electron 的 Partitions/mylike-ui）；
    data_directory 创建失败（0x800700AA）重试 6×800ms。
11. 验收脚本可复用：D:/cargo-target/acceptance.sh、single-instance.sh（真实库副本 D:/mylike-acceptance/user-data）。

review findings（Step-5 全范围审查原文 80 行，下面 A–F 是它的穷尽映射，15 条都在这里没有遗漏）。
**执行顺序：P0（A→B→C，三条阻断，审查原文第 3–16 行）→ P1（D，7 条行为漂移，原文第 24–62 行）→「本次范围 1–9」（E 的 5 条已落在范围 1/5/7/9 里）→ F（更新 handoff 过期偏差）→ 文档收尾。**
每组做完跑 5 个 crate 测试基线，不得回退 11+15+69+199+74。
A. 阻断-1（原文第 3–6 行）：src-tauri/src/commands.rs:21-31,79-86,105-114 + shell.rs:123-130——三个命令只校验 window.label() 与顶层 url，
   未校验 senderFrame === mainFrame；同源 Folio iframe 可直接调 __TAURI_INTERNALS__.invoke 绕过 bridge.js 的 window.top 检查。
   补 native 校验；若 Tauri 2.13 command 拿不到 frame，就在 all-frames 初始化脚本里对非顶层 frame 移除/毒化 __TAURI_INTERNALS__
   与 __TAURI__，把残留风险写进 handoff §12（不要谎报已解决）。
B. 阻断-2（原文第 8–11 行）：src-tauri/src/ports.rs:236-245,261-273 + crates/services/src/download.rs:521-546 + http.rs:119-128——
   CookieProvider 必须按目标 URL 取 Cookie（domain/path/secure 匹配），未匹配不发 Cookie 头；不要把 douyin.com 全量 Cookie 发给 CDN。
   改 trait 后同步 crates/app 与测试。
C. 阻断-3（原文第 13–16 行）：crates/app/src/error.rs:65-72 + services/http.rs:201-206,225-238 + download.rs:588-593——
   reqwest 原始错误（含 signed URL）不得进 publicError；改固定公开文案 + .with_diagnostic(...) 只进本地日志。
D. 行为漂移 7 条（原文第 24–62 行）：shell.rs:80-86 is_ui_url 限端口（url.port().is_none()）；commands.rs:24,82,108 三个参数改 Value，
   类型错也返回既有错误封包；services/media_cache.rs:413-425 Range 解析失败走 200、仅不可满足才 416；
   bridge.js:74-80 缩放写入 Promise 链串行；win32.rs:78-81 单实例 mutex 失败不要 fail-open（退出 + 提示）；
   crates/app/validate.rs:109-110,188,537 JS whitespace 集合；handlers_favorites.rs:1100-1104 抽屉目录多选（端口返回 Vec<String>）。
E. 标【S5b-2】的 5 条已落在本轮范围里：media/local 流式（范围 5）、本地视频封面抽帧（范围 5）、
   staging 排除 folio（范围 1）、写回关闭提示按钮语义（范围 7/9）；另 1 条抽屉目录多选已在 D 里。不重复列。
F. 收尾时把 s5b-handoff.md:160-161 的过期偏差改成实际状态（原文第 75–78 行）。
（P0-A 是唯一需要设计判断的；若两轮内无定论，先修 B/C/D 并推进范围 1–9，把 A 标成“未定”写进 handoff，别卡死整轮。）

完成后把 §S5b-2 追加到 docs/rust-migration/s5b-handoff.md，更新 MIGRATION.md §5/§6/§7（体积目标与灰度策略若仍未定，
如实保留），并把进展追加到 .workbuddy/memory/ 当日日志。
```

## 7. 尚未决策 / 风险

- 正式构建工具链：**已定 MSVC**（`apps/desktop-rs/rust-toolchain.toml` 固定 `stable-x86_64-pc-windows-msvc`；`INCLUDE`/`LIB` 手动设置或 vcvars64.bat，见 README「S5b 壳构建与验收」）；S5b-4 最终安装器 7,240,432 字节、便携版 28,466,688 字节，**体积目标未定**
- C 盘空间：`apps/desktop-rs/target` 约 16.6 GB 未清理；本次复测 C 盘约 25 GB 可用，构建仍用 `CARGO_TARGET_DIR=D:/cargo-target/mylike-desktop-rs`，建议 `CARGO_BUILD_JOBS=2`
- 迁移策略：**已定：一次性替换外壳，不保留 Electron 回退**（2027-01-01 用户拍板）。Rust/Tauri 壳为唯一实现；登录态无法从 Electron Chromium 迁移到 WebView2，所有用户需重新扫码（首次启动提示已实现）；发布前仍需完成真实 NSIS/便携安装验收，以及 2.4.0 发布后的在线更新安装验收
- S5b-4 剩余风险：原生 IStream 已落地，但 WebView2 JS `fetch` 仍会 materialize 完整 body；P0-A 同源跨 Realm 已通过独立 origin 收口（`topBridge=BLOCKED:SecurityError`）；在线更新：GitHub `latest` 已修正为 v2.4.0，真实 2.3.2→2.4.0 便携版下载/复制/退出/清理已验证，但旧版 `CmdLauncher` 拉起新 exe 时因 cmd.exe 引号转义失败（`Windows 找不到 '\\' 文件`），已在源码修复并加回归，待并行会话编译恢复后重建发版；物理键盘已在可见桌面通过；写回关闭提示已改用 TaskDialog（`后台继续进行` / `关闭本次同步`，ESC/关窗=继续后台，`dialog-smoke.ps1` 三动作通过）
- 发布版本：**已定 2.4.0**（2027-01-01 用户确认；`tauri.conf.json` 与 `src-tauri/Cargo.toml` 已改为 2.4.0，Electron `apps/desktop/package.json` 保持 2.3.2 不再发布）。2.4.0 发版候选：NSIS 7,229,886 字节（SHA-256 `9d2f566e…304362`）、便携 28,559,872 字节（SHA-256 `9d7aebf5…dd7033d`），打包版 6 项冒烟 + dialog-smoke + 真实账号写回归（含作品级 add/uncollect 读回）通过；完整哈希与证据见 s5b-handoff §17.8
- 失去合并上游的能力（近 90 天 93 次提交）
- 长时间分页（10~20 页）与高频写操作的风控触发率未压测
- **完成度边界**：S5b-4 收口后，Rust/Tauri 主线可在下一次会话（发布决策 + NSIS/便携真实安装验收）收尾并关闭 S5，即“Electron 外壳已被替换、主流程迁移完成”。但**完整功能对齐未 100% 结束**：S4 延期的 `ai-classifier`、`video-transcription` 编排、`subtitle-ocr-pool` 属独立后续能力，是否另开 S6 由产品优先级决定，不阻塞 S5；在线更新安装闭环仍需真实高于 2.3.2 的 release 才能验收。

## 8. video-transcription / subtitle-cor-pool 未决项收口（2027-01-01）

- `video-transcription` 编排、同 key 在途共享、真实 SenseVoice E2E 已完成；本次不再重做。内存缓存/检查点与 TS 一致，性能优化按用户决定不做。
- `subtitle-ocr-pool` 已接入 Rust shell：`AppState::transcriber()` 通过 `MYLIKE_OCR_BINARY` 显式创建 CLI 工厂并注入 OCR 池；未配置时保持纯语音。`MYLIKE_OCR_ARGS` 支持 JSON 数组/空白分隔参数，`MYLIKE_OCR_MODEL_DIR` 可选并校验模型三文件。
- 新增可选 Node sidecar `src-tauri/resources/ocr/ocr-cli.cjs` 并加入 Tauri resources；安装包不捆绑 Node/ONNX，OCR 仍是 opt-in。配置和真实识别证据见 `docs/rust-migration/s4-handoff.md` §12.4。
- 修正此前“OCR 模型缺失”的漏检：模型已在 pnpm `@gutenye/ocr-models` 包的 `assets` 中。真实 PP-OCRv4 帧识别经 sidecar → `CommandOcrEngine` → 2-worker Rust pool 通过，文本“字幕识别测试”、置信度 98.18%。
- 真实抖音视频回归：作品 `7554620215498640700`（20.063 秒）首次 OCR+语音 91,516 ms、2 segments、第二次 1 ms 命中缓存；OCR 实际调用 6 次，画面无字幕故返回空文本。修复显式模型目录重复拼路径与 ffmpeg 非 full-range YUV 抽帧失败。
- 常驻 OCR worker 与限时快速路径已实现：`MYLIKE_OCR_WORKER_SCRIPT` 启用 JSON-lines 常驻 PaddleOCR；`MYLIKE_TRANSCRIPTION_MAX_SECONDS` 走本地片段、批量抽帧、30 秒语音窗口一次加载模型。访谈前 180 秒最终 **57.9 秒**完成（98 cues / 6 语音窗口 / 28 segments），第二次 1ms 缓存。详见 s4-handoff §13。
- 六包全量 **436** 条测试通过（11 + 15 + 69 + 250 + 82 + 9），desktop check/build 通过。
- 仍未关闭的边界：尚缺带字幕的真实抖音视频验证 OCR 文本进入最终 reconcile；原生 `ort` / `ocrs` / `leptess` MSVC 验证仍受离线依赖缺失阻塞，但 CLI 路线已有真实证据；默认安装纯语音，OCR 需显式配置 CLI 环境。
- **2027-01-01 20:55 默认路径切换**：`transcribeVideo` 未设置 `MYLIKE_TRANSCRIPTION_MAX_SECONDS` 时改走 `VideoTranscriber::transcribe_fast`（新增）：完整视频一次本地拷贝 + 批量抽帧 + 常驻 OCR 池 + 30 秒批量 SenseVoice 窗口；设置该变量仍走 `transcribe_fast_prefix` 限时前缀。旧 `transcribe()` 保留给兼容/旧基准测试。`scan_local_subtitle_frames` 抽帧超时放宽到 600 秒，完整下载超时 1800 秒。新增 1 条完整视频 fast 路径测试；五 crate **427** + desktop **9** = **436** 全绿（20:58）。
- **本机用户级 OCR/语音环境变量**（仅本机，不是仓库配置）：`MYLIKE_OCR_BINARY=D:\nodejs\node.exe`、`MYLIKE_OCR_WORKER_SCRIPT=<repo>\apps\desktop-rs\src-tauri\resources\ocr\ocr-worker.cjs`、`MYLIKE_OCR_MODEL_DIR=<repo>\apps\desktop\node_modules\.pnpm\@gutenye+ocr-models@1.4.2\node_modules\@gutenye\ocr-models\assets`、`MYLIKE_OCR_NODE_MODULES=<repo>\apps\desktop\node_modules`、`MYLIKE_SHERPA_ONNX_BINARY=D:\mylike-acceptance\tools\sherpa-onnx\...\bin\sherpa-onnx-offline.exe`、`MYLIKE_SENSE_VOICE_MODEL_DIR=C:\Users\zwy0824\Documents\WeFlow\models\sensevoice`；合成字幕帧经 `ocr-worker.cjs` 返回“字幕识别测试”（0.974）。
- **中间产物清理（20:52）**：已删 `D:/cargo-target/mylike-desktop-rs/release/bundle` 与旧 release `MyLike.exe`、`apps/desktop-rs/target`、`smoke.pdf`/`smoke.log`、`D:/mylike-ocr-regression`；`exports/` 为用户数据导出保留未删。发版重建与在线更新/NSIS 验收按用户要求放到最后。
- **2027-01-02 原生 OCR 接入（ort 2.0.0-rc.15 + PP-OCRv4）**：依赖解锁——联网（rsproxy + 代理）后 `ort=2.0.0-rc.15`（`std` + `load-dynamic`，不静态链接/不下载）与 `image=0.25.10`（仅 `jpeg`）在 `mylike-services` 可选 feature `native-ocr` 下解析并编译通过；运行时 `ort::init_from` 动态加载 `onnxruntime.dll`（本机取自 onnxruntime-node 1.31.1，31,736,672 B；三模型 15,594,089 B，合计 47,330,761 B / 45.14 MiB，LZMA 压缩估算 21.46 MiB）。许可：ort/ort-sys/image/zune 为 MIT OR Apache-2.0（zune 另 Zlib），libloading ISC，moxcms/pxfm BSD-3-Clause OR Apache-2.0，onnxruntime MIT，PaddleOCR 模型 Apache-2.0。`Cargo.lock` 无新增 tauri-plugin，reqwest 仍 rustls+ring。
- 新增 `crates/services/src/native_ocr.rs`：`NativeOcrEngine` 实现 `OcrEngine`（`source=Guten`、置信度 0..1、bbox 像素坐标；每池槽位懒加载 det+rec，`spawn_blocking` 推理，`release` 非阻塞）；完整移植 `@gutenye/ocr-node` 1.4.9 流程（32 倍数黑边填充、BGR/255 NCHW、阈值 0.03 二值化、连通分量轮廓→minAreaRect→unclip 1.5 外扩、透视裁剪、高 48 识别、CTC 字典+空格、mean≥0.5、中线分组空格合并）。`crates/app/src/transcription_config.rs` 优先原生引擎（`MYLIKE_OCR_MODEL_DIR` / `MYLIKE_ONNXRUNTIME_DLL` 或 `resource_dir/ocr/models` + dll），`MYLIKE_OCR_WORKER_SCRIPT` / `MYLIKE_OCR_BINARY` 保留兜底；`AppConfig.resource_dir` 由 shell 注入；`src-tauri` 启用 `mylike-app/native-ocr`。未改 `apps/desktop/**` TS。
- 验收：新增 services 12 条 native 单测（`--features native-ocr` 283 条）、app 2 条 feature-gated（104 条）；默认五 crate **474** + desktop **15** = **489** 全绿（实际基线，未回退）。合成帧文本一致（0.97721 vs Node 0.97714）；60 帧对比字幕带 52 block：35 精确 + 10 仅空白 + 8 实质差异（7 处 `OpenAl`/`OpenAI`、1 处 `的`/`地`），bbox 最大差 2.76 px、均值 0.34 px，置信度均值差 0.028。真实作品 `7638506200040099098` 前 60s（release）：原生 OCR 3,656 ms vs Node 4,623 ms，端到端 6,887 ms vs 7,186 ms，均 9 segments、文本 322 vs 321 字（1 个多余 `1`）；进程树峰值内存 819.5 MB vs 2,132.3 MB。详见 s4-handoff §14。
- 打包/默认：默认 installer 仍不带 dll+模型（不增体积；如捆绑按压缩估算各 +~21.5 MiB），OCR 在资源就绪时自动默认启用、缺失时自动回退 sidecar/纯语音；本轮未重建发布包，长视频原生回归未跑。
