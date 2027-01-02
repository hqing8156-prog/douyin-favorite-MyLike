# MyLike Rust/Tauri 可行性探针（Spike）

用最小的 Tauri 2 + WebView2 应用，验证「保留 React/Folio 前端、把 Electron 主进程换成 Rust」之前最不确定的几件事。
这是试验代码，不是最终架构；正式迁移时建议改用 MSVC 工具链。

## 探针结果（2026-12-30，本机实测）

| # | 探针 | 结果 | 关键数据 |
| --- | --- | --- | --- |
| 1 | 用 `rusqlite` 读取现有 `%APPDATA%\MyLikeElectron\mylike.sqlite`（复制后只读，不动原库） | 通过 | SQLite 3.55.0，46 张表，`works` 19459 行，`accounts` 2 行，40.6 MB |
| 2 | 自定义协议 `http://mylike.localhost/media/range-test` 的 Range 流式响应 | 通过 | `bytes=100-199` → 206 + `Content-Range: bytes 100-199/65536` + 字节逐一匹配；全量 200/65536；越界 416 |
| 3 | 独立 WebView2 数据目录打开 `https://www.douyin.com/user/self?showTab=like`，页面加载完成后 `eval_with_callback` 取回页面信息 | 通过 | 页面正常创建 renderer 并加载；脚本返回 `href`、311 字节 Cookie、UA `Chrome/159.0.0.0 ... Edg/159.0.0.0` |
| 4 | WebView2 环境与 Tauri 全局 API | 通过 | `window.__TAURI__` 可用，`http://tauri.localhost/`，20 核 / 16 GB |
| 5 | 在抖音页面上下文里复刻 `page-request.ts` 的 likes 请求（`src/likes_probe.js`） | 通过（登录后） | 扫码登录后：`profile/self` 200 + `status_code=0`（昵称「扣一让锑消失」，523 ms）；`/aweme/v1/web/aweme/favorite/` 200 + `status_code=0`，`aweme_list` **20 条**、`has_more=1`、`max_cursor=1798469213000`，响应 1.82 MB / 740 ms；未登录时该接口会挂起（见坑 7） |
| 6 | 全部只读接口 + 连续分页（`src/collection_probe.js`） | 通过（11/11 步骤） | 同一窗口内 11 步、约 15 s 跑完，全部 HTTP 200 + `status_code=0`，前后均无验证码（`riskBefore/riskAfter.captcha=false`）：① 喜欢列表连续 3 页 20/19/19 条、**0 重复**（累计 58 条，单页 0.6~1.1 s）；② 收藏列表 POST（`x-secsdk-csrf-token: DOWNGRADE`）18 条；③ 收藏夹 20 个、`cursor=20`；④ 收藏夹内容 7 条（用 `collects_id_str` 才拿到，见坑 9）；⑤ 收藏合集 15 个；⑥ 合集作品 15 条、`has_more=1`；⑦ 作品详情 `aweme_detail` 完整、id 匹配、含 `video` 和 `authentication_token`；⑧ 评论 20 条、`total=166`；⑨ 评论回复 12/12 条（`comment_id` 取自评论页、`item_id=aweme_id`）；⑩ 弹幕第一窗口（0~32 s）4 条、`total=12`，123 ms |

| 7 | 挂起超时兜底：Rust 侧墙钟 abort（`probe_hang` 命令） | 通过 | 页面脚本不设任何定时器，只 fetch 一个「只收不回应」的本地 URL（`http://127.0.0.1:38999/hang`，服务器确认收到 `GET /hang` 且不返回）；Rust 每 500ms 轮询、15s 时 eval 调 `__mylikeProbeAbort()`，页面在 **15.368 s** 结束（`errorName=RUST_TIMEOUT_ABORT`），不再出现 81.6 s 那种长时间挂起 |

| 8 | 多账号隔离：两个独立 profile 同时在线（`probe_isolation`） | 通过 | 同时打开 `douyin-probe`（主号「扣一让锑消失」）与 `douyin-probe-2`（小号「i miss you」）两个窗口，各自 `profile/self` 均返回 `status_code=0`，`sec_uid` 不同（`sameAccount=false`），Cookie 互不干扰 |
| 9 | 写操作（仅小号，`src/write_probe.js`）：收藏 / 收藏夹新建·重命名·移入·移出·删除 / 取消收藏 / 取消点赞 | 全部实测通过（分多次运行） | 每步都是「写 → 重新读回校验」：`favoriteAdd`（detail `collect_stat` 0→1）、`favoriteRemove`（1→0）、`folderCreate`（列表出现 `rs-probe-w`）、`folderRename`（改名为「整理夹二」校验成功）、`folderAdd`（`folderItems` 出现目标作品）、`folderRemove`（移出后为空）、`folderDelete`（列表不再出现）、`unlike`（detail `user_digged` 1→0 且喜欢首页不再出现）均通过；测试收藏夹每次自动删除，用户原有收藏夹未动。**注意**：最后一次连跑因平台对小号收藏动作静默限流（见坑 17）而 `write=false`，其余 7 项仍通过 |

完整报告见 `spike-report.json`。

## 运行

前置：Rust 工具链（本机用 `x86_64-pc-windows-gnu` + MSYS2 MinGW 包）和 `C:\Users\zwy0824\.workbuddy\binaries\mingw64\bin`（gcc / dlltool / windres / crt 等）。该目录缺失时 `cargo build` 会在 proc-macro 链接阶段报 `dlltool.exe not found`。

```bash
cd apps/desktop-rs
export PATH="/c/Users/zwy0824/.workbuddy/binaries/mingw64/bin:/c/Users/zwy0824/.cargo/bin:$PATH"
cargo build

# 手动模式：打开面板，点按钮跑探针
./target/debug/mylike-desktop-rs.exe

# 自动模式：启动后自动跑完所有探针并写报告
MYLIKE_SPIKE_AUTO=1 \
MYLIKE_SPIKE_REPORT="C:/Users/zwy0824/Documents/Codex/2026-10-28/wo/work/douyin-favorite-MyLike/apps/desktop-rs/spike-report.json" \
./target/debug/mylike-desktop-rs.exe
```

默认不追加任何浏览器参数（与正式版一致，WebView2 默认沙箱）。只有在受限会话（例如自动化 agent 的受控子进程）里默认沙箱会崩溃，此时在前面加 `MYLIKE_SPIKE_NO_SANDBOX=1` 走 `--no-sandbox --disable-gpu` 兜底。同一时间只能运行一个实例（同一 WebView2 数据目录被两个进程共用会报 `0x8007139F`）。

验证挂起超时兜底（探针 7）时，额外设 `MYLIKE_SPIKE_HANG_URL` 指向一个只收不回应的地址（例如本地 `node -e "require('http').createServer(()=>{}).listen(38999,'127.0.0.1')"` 后设 `http://127.0.0.1:38999/hang`），自动模式会在 collection 探针之后顺带跑它并把结果记入 `checks.hang`。

验证多账号与写操作（探针 8/9）：先把小号扫码登录进第二个独立窗口——运行面板，点第 8 张卡「打开小号窗口（扫码登录）」，在弹出的窗口里用**小号**扫码（登录态存 `profiles\douyin-probe-2`）。之后执行 `MYLIKE_SPIKE_WRITE=1 MYLIKE_SPIKE_AUTO=1 ...`，会自动跑隔离探针 + 写操作探针（在 `douyin-probe-2` 里新建并删除 `rs-probe-w`/「整理夹二」测试夹，并取消一条小号喜欢的点赞）；加 `MYLIKE_SPIKE_SKIP_UNLIKE=1` 可跳过不可逆的取消点赞。

## 踩到的坑（迁移时要知道）

1. **WebView2 沙箱崩溃只在受限会话出现（已结案）**：在自动化 agent 的受控子进程里，`msedgewebview2.exe` 会在 `msedge.dll` 中以 `0xc0000005` 崩溃并在建窗阶段卡死且无报错；但在正常桌面会话里（用户在本人终端实测，无任何额外参数）主窗口、抖音子窗口、喜欢列表全部正常。现在默认不传沙箱参数，受限会话里用 `MYLIKE_SPIKE_NO_SANDBOX=1` 追加 `--no-sandbox --disable-gpu` 兜底，两条路径都验证过。
2. **同步命令里创建窗口会卡死主线程**：`probe_douyin` 最初写成同步 `fn`，在命令内调用 `WebviewWindowBuilder::build()` 会阻塞 Tauri 消息泵，窗口出来了但命令永不返回；改成 `async fn` 即正常。后续移植「登录/验证窗口」必须异步。
3. **Windows 上自定义协议不是 `mylike://`**：页面侧要用 `http://mylike.localhost/...`；跨源 `fetch` 带 `Range` 会触发预检，需要处理 `OPTIONS` 并返回 `Access-Control-Expose-Headers: Content-Range` 等 CORS 头。
4. **WebView2 的 UA 带 `Edg/xxx`**：与 Electron 的 `Chrome/xxx Electron/xxx` 不同，抖音页面可能据此有指纹差异，引擎迁移后需实测风控/验证码触发率。
5. **API 能力已确认**：Tauri 2.13 的 `WebviewWindowBuilder::data_directory`（独立账号 profile）、`eval_with_callback`（executeScript 返回值）、`on_page_load` 都有；但 `printToPDF`、Cookie 变更事件、`render-process-gone` 等仍需 `webview2-com` 直接调 COM。
6. **WebView2 的 ExecuteScript 不 await Promise**：Electron 的 `executeJavaScript` 会等待 Promise 结果；Tauri/WebView2 的 `eval_with_callback` 只返回同步值。异步请求要「同步返回 started + 结果写 `window.__x` + Rust 轮询」。
7. **抖音会包装 `fetch` 与 `XMLHttpRequest`**：页面里的 `fetch` 已是 secsdk 包装后的函数。未登录时：`/`（首页 HTML，~1 MB）和 `/aweme/v1/web/user/profile/self/`（323 字节，`status_code:8 用户未登录`，~100ms）都能正常在页面上下文返回；但 `/aweme/v1/web/aweme/favorite/` 的 fetch 始终不 settle、XHR 只到 `readyState=2` 后挂起（无 `performance` 资源条目），且 `AbortController`/`xhr.timeout` 都未生效。**同一 profile 扫码登录后该接口正常返回 200 + 20 条作品**——所以这是未登录时的平台行为，不是 WebView2 的问题。另外实测在页面 `readyState=interactive`（SDK 尚未包装 fetch）时直接请求喜欢接口也能成功返回 200 + 20 条（`fetchWrapped:false`）。
8. **同一个 WebView2 数据目录不能被两个进程同时打开**：会报 `0x8007139F`（`ERROR_INVALID_STATE`），且旧实例残留时会让人误以为是建窗代码问题；正式版需要检测/等待已有实例退出（对应 Electron 的单实例锁语义）。主窗口目前是在 `setup` 里通过 `tauri::async_runtime::spawn` 异步创建的。
9. **收藏夹 id 超过 2^53，必须用 `collects_id_str`**：`collects_id` 是 JSON number，`7706577855416948507` 在 JS 里会变成 `7706577855416949000`；用它请求 `/collects/video/list/` 会拿到 `status_code=0`、`aweme_list=[]` 的空结果，看起来像“收藏夹本来就是空的”。改用 `collects_id_str` 后同一收藏夹返回 7 条。`parseFavoriteFolder` 已按 `collects_id_str ?? collects_id` 处理，Rust 侧反序列化大整数（serde_json `arbitrary_precision` 或 `Value` 直接取字符串字段）同样要注意。
10. **验证码检测别用宽泛的 DOM 选择器**：抖音页面 DOM 里长期存在一个隐藏的 captcha 候选元素，`querySelector('[class*="captcha"]')` 会一直为真，导致每次都被误判成风控命中。必须沿用 `page-state.ts` 的逻辑：可见性门槛（≥30×15、在视口内、不被 `hidden/inert/aria-hidden` 屏蔽、`checkVisibility` 为真）+ 控件特征（`/captcha` iframe、`secsdk-captcha` 类名、滑块文字/滑块子节点）。探针 6 已按此实现，并把命中元素的标签/类名记进 `riskBefore/riskAfter` 便于核对。
11. **收藏列表是要 POST 的**：`/aweme/v1/web/aweme/listcollection/` 必须 `POST` + `content-type: application/x-www-form-urlencoded;charset=UTF-8` + `x-secsdk-csrf-token: DOWNGRADE`（body `cursor=0&count=20`），GET 不会工作；其余 `folders/folderItems/mixList/mixItems/detail/comments/commentReplies/danmaku` 均为 GET + 页面指纹参数 + `msToken`。
12. **页面内 `setTimeout`/`AbortController` 超时不可靠（已加 Rust 侧兜底）**：`commentReplies` 曾偶发卡 **81.6 s** 才抛 `AbortError`——`setTimeout(abort, 10000)` 早就设了，但 abort 没有在 10 s 生效，重跑一次 374 ms 就返回了正常数据。修复分两层：① 页面脚本里每个请求改成 `fetch` 与「放弃」Promise 竞速，放弃由页面定时器或 Rust eval 调 `window.__mylikeProbeAbort()` 触发，**即使底层 fetch 永不 settle 也能立刻结束当前步骤**，失败后自动重试 1 次（`attempts`/`abortReasons` 记录在结果里）；② Rust 侧每 500 ms 轮询 `inFlight.startedAt`，墙钟超过 15 s 就主动 eval 触发放弃（返回 `rustAborts` 计数）。探针 7 用一个只收不回应的本地 server 验证了这条链路：**15.368 s 结束**。**迁移到正式引擎时，超时必须由 Rust 侧墙钟驱动 + 重试，不能信任页面内的定时器或 `AbortSignal`。**
13. **弹幕 token 来自 detail 响应**：`/danmaku/get_v2/` 需要 `group_id=item_id=aweme_id`、`start_time/end_time/duration`（毫秒，窗口 32 s）和 `authentication_token`；该 token 与 `danmaku_control.danmaku_cnt` 都在 `aweme_detail` 里（对应 `parse.ts` 的 `danmakuInfo`）。实测 detail 返回 `authentication_token`、`danmaku_cnt=12`、`video.duration=143616`，弹幕接口第一窗口返回 4 条、`total=12`、123 ms。请求不需要浏览器 fingerprint 参数（page-request.ts 的 danmaku 分支也不带），只需 `app_name=aweme&format=json` + `msToken`。
14. **收藏夹写操作（`/collects/maintain/`）的 action 映射与改名冷却**：`action=1` 创建（返回 `collects_info`，id 用 `collects_id_str`）、`action=0` 改名、`action=2` 删除；`action=3/4/5/6` 均返回 `status_code=5 参数不合法`。改名有**冷却**：收藏夹**最后一次写入（新建/移入/移出）后约 30 秒内**改名返回 `3002184 操作失败`，等 33 s 后同一请求 `status_code=0` 成功。`secret` 用 `parseFavoriteFolder` 的 `private = (status === '0') ? '1' : '0'`（status '1' 的夹传 '0'）。另有敏感词拦截：`collects_name=测试改名` 返回 `3009006 文字含有敏感信息，换一个试试吧`（也说明请求结构本身被服务端识别）。原项目 `response-policy.ts` 已把 3002184 映射成「请等待约 30 秒后重试」。
15. **写操作后状态最终一致，校验必须轮询**：`favoriteAdd` 返回 `status_code=0` 后，600 ms 内 detail 的 `collect_stat` 可能仍是 `'0'`；实测要等 1~2 s 才变 `'1'`。`folderCreate/folderAdd/folderRemove/folderRename/folderDelete/favoriteRemove/unlike` 同理。探针校验统一改成最多 8 次 × 600 ms 轮询（记录 `verifyTries`）。**引擎里不能只看 `status_code==0` 就认定成功，必须再读回确认；`status_code==0` 也不代表平台真的执行了（见坑 17）。**
16. **写接口的传参方式**：`favoriteAdd/favoriteRemove`（`/aweme/collect/`）和 `unlike`（`/commit/item/digg/`）走 `POST` + `application/x-www-form-urlencoded` body（`aweme_id/action/aweme_type` 或 `aweme_id/item_type/type`），query 只带基础参数；`favoriteFolderAdd/Remove`（`/collects/video/move/`）是 `POST` + **query 参数**（`item_ids/item_type=2/to_collects_id` 或 `from_collects_id/collects_name[/update_collects_sort=true]`），无 body；`maintain` 也是 `POST` + query（`version_code=230000&version_name=23.0.0`）。
17. **收藏动作会被平台静默限流（返回 `status_code=0` 但状态不变）**：同一个小号在约 15 分钟内做了 8 次左右「收藏 → 取消收藏」后，`/aweme/collect/` 依旧返回 HTTP 200 + `status_code=0`，但 detail 的 `collect_stat` 轮询 5 s 仍为 `'0'`，换另一条作品也一样（`folderAdd` 随之无效：收藏夹移动要求作品已在收藏中）。此时 `folderCreate/Rename/Delete/favoriteRemove` 仍正常。结论：**写操作必须做「写后读回校验」，不能把 `status_code=0` 当成功**；限流按账号/时间窗生效，测试时应轮换目标作品并控制频率。

## 下一步可做的验证

- ~~登录后验证喜欢列表~~：已完成（见上表第 5 项）。登录态持久化在 `%APPDATA%\mylike-rs-spike\profiles\douyin-probe`，之后自动运行不需要重新扫码。
- ~~全部只读接口~~：已完成（见上表第 6 项，11/11 步骤：`self` / `likes` 3 页 / `favorites` / `folders` / `folderItems` / `mixList` / `mixItems` / `detail` / `comments` / `commentReplies` / `danmaku`，全程无验证码）。
- ~~仅剩写操作未验证~~：已完成（见上表第 9 项与坑 14~17）。小号登录态持久化在 `%APPDATA%\mylike-rs-spike\profiles\douyin-probe-2`；运行 `MYLIKE_SPIKE_WRITE=1 MYLIKE_SPIKE_AUTO=1 ...` 会顺带跑隔离 + 写探针，`MYLIKE_SPIKE_SKIP_UNLIKE=1` 可跳过不可逆的取消点赞。
- 风控压力观察：目前单次约 15 个请求 / 15 秒无异常；可放大到 10~20 页连续翻页观察验证码或接口降级（`status_code` 非 0 / 空列表 + `has_more=1`）；写操作侧已发现「收藏静默限流」（坑 17），可继续观察恢复时间。
- ~~多账号隔离~~：已完成（见上表第 8 项：两个独立 profile 同进程同时在线，`sec_uid` 不同、Cookie 隔离）。同 profile 仍不可被两个进程同时打开（`0x8007139F`）。
- 注册/登录窗口在 Tauri 里的实现（`probe_douyin` 那种独立 profile 窗口 + 手动扫码已够用，正式版要处理单实例与 profile 锁）。
- 再往后：`printToPDF`、OCR（ONNX/tesseract）、SenseVoice（sherpa-onnx）在 Rust 侧的绑定；随后是正式的 storage → engine → services → shell 迁移评估。

## S5b 壳（`src-tauri`）构建与验收（2026-12-31）

壳是 `apps/desktop-rs/src-tauri`（package `mylike-desktop`，bin `MyLike`），与顶层 spike package（`mylike-desktop-rs`）并存，互不影响。

```bash
cd apps/desktop-rs
# 若从仓库根目录用 --manifest-path 调用 cargo，rustup 不会自动发现子目录的
# rust-toolchain.toml；必须显式设置 RUSTUP_TOOLCHAIN，否则会误用默认 GNU 工具链。
export RUSTUP_TOOLCHAIN="stable-x86_64-pc-windows-msvc"
# MSVC 环境：不调用 vcvars64.bat（沙箱会拦 reg.exe），直接给 INCLUDE / LIB
export PATH="/d/VS2022/BuildTools/VC/Tools/MSVC/14.44.35207/bin/HostX64/x64:/c/Program Files (x86)/Windows Kits/10/bin/10.0.26100.0/x64:/c/Users/zwy0824/.cargo/bin:$PATH"
export INCLUDE='D:/VS2022/BuildTools/VC/Tools/MSVC/14.44.35207/include;C:/Program Files (x86)\Windows Kits\10\Include\10.0.26100.0\ucrt;C:/Program Files (x86)\Windows Kits\10\Include\10.0.26100.0\um;C:/Program Files (x86)\Windows Kits\10\Include\10.0.26100.0\shared;C:/Program Files (x86)\Windows Kits\10\Include\10.0.26100.0\winrt'
export LIB='D:/VS2022/BuildTools/VC/Tools/MSVC/14.44.35207/lib/x64;C:/Program Files (x86)\Windows Kits\10\Lib\10.0.26100.0\um\x64;C:/Program Files (x86)\Windows Kits\10\Lib\10.0.26100.0\ucrt\x64'
# C 盘只剩 1~2 GB 时必须把构建产物放到 D 盘，否则 tao / link.exe 报「磁盘空间不足」(os error 112)
export CARGO_TARGET_DIR="D:/cargo-target/mylike-desktop-rs"
cargo build -p mylike-desktop

# 验收（复制一份真实库做验证，不动 %APPDATA%\MyLikeElectron）
MYLIKE_USER_DATA="D:/mylike-acceptance/user-data" MYLIKE_HEADLESS=1 MYLIKE_TRACE=1 \
  "$CARGO_TARGET_DIR/debug/MyLike.exe"
```

- `MYLIKE_TRACE=1` 把每条命令与协议请求打到 stderr（`[mylike] snapshot ok=true`、`[mylike] protocol mylike://localhost/ui/index.html -> 200`）。
- reqwest 用 `rustls-no-provider` + ring（`ReqwestHttpClient::new` 里安装 provider），不再需要 NASM / cmake。
- `tauri::generate_context!` 在编译期内嵌 `apps/desktop/out/renderer`；前端重建后要 touch `src-tauri/src/main.rs` 才会重新内嵌。
- vite 默认会清空 `out/renderer/folio`（472 个文件），批量删除守卫会拦截；用 `apps/desktop/electron.vite.tauri.config.ts`（`emptyOutDir: false`）原地构建。
- `pnpm exec tsc --noEmit` 目前有 2 条**既有**错误（`tests/oracle/storage-oracle.test.ts:79` 的 `'line' is of type 'unknown'`），与本次改动无关。

### S5b-2 正式打包与冒烟（2026-12-31）

先按上面的 MSVC 环境设置 `PATH` / `INCLUDE` / `LIB`，然后：

```bash
export CARGO_TARGET_DIR="D:/cargo-target/mylike-desktop-rs"
export CARGO_BUILD_JOBS=2
cargo install tauri-cli --version "^2.13" --locked
node scripts/package.mjs

MYLIKE_USER_DATA="D:/mylike-acceptance/user-data" \
MYLIKE_EXE="$CARGO_TARGET_DIR/release/MyLike.exe" \
  node scripts/tauri-smoke.mjs
```

- `package.mjs` 必须从 `src-tauri` 调用 Tauri CLI，避免误打包 workspace 顶层的 spike bin。
- staging 由 `scripts/stage-frontend.mjs` 生成，明确排除 `folio` 与 `main`；阅读器保持按需下载。
- 首版产物：NSIS `MyLike-2.3.2-win-x64-setup.exe`（6.9 MiB）、便携 `MyLike-2.3.2-win-x64-portable.exe`（27.3 MiB）。
- 冒烟覆盖启动/协议/查询/旧库/PDF/WM_CLOSE 退出；物理键盘缩放在无头环境只验证偏好命令，未验证真实按键。
- 已知限制：media/local 仍整体缓冲（Tauri responder 无流式接口）；子 frame IPC 仅初始化脚本毒化；真实账号和在线更新安装未验收。详见 `docs/rust-migration/s5b-handoff.md` §14。

### S5b-3 原生流式与剩余验收（2026-12-31）

- media/local 由 WebView2 COM `WebResourceRequested` + 有界文件 `IStream` 服务；512 MiB Range/字节/内存、真实 H.264 播放/seek、ffmpeg 本地封面通过。JS `fetch().arrayBuffer()` 仍会缓冲完整 body，不能宣称 fetch 端到端流式。
- 命令改走私有 WebMessage：顶层精确主文档 + 每进程 nonce，子 frame 由 `ICoreWebView2Frame2::WebMessageReceived` 原生拒绝。同源 iframe 调用 `top.mylike` 的跨 Realm 残留仍需 sandbox/独立 origin。
- 真实账号健康、单轮采集、云收藏夹 create/read-back/delete/read-back、已安装 Folio 目录通过；真实更新检查为 2.3.2→2.3.2，无新版本可验安装。
- 物理键盘有一次通过，自动重跑受窗口焦点影响；`zoom-smoke.mjs` 需交互桌面复跑。
- 五 crate `11 + 15 + 69 + 200 + 76`、desktop 6 条测试、check/build 通过。现有 S5b-2 release 产物未重建，发布前需重新打包。详见 `docs/rust-migration/s5b-handoff.md` §15。

### S5b-4 发布前收口（2026-12-31）

- Folio iframe 改为独立 origin `http://folio.mylike.localhost/index.html`；主文档 CSP 与主 bundle 的唯一 iframe 地址在服务时定向改写，未新增 TS/TSX 改动。独立 origin 保留 Folio 的 localStorage/IndexedDB，同时用 SOP 阻断 `window.top.mylike`。
- `frame-smoke.mjs` 真实回归：`topBridge=BLOCKED:SecurityError`、`nativeChild=REJECTED`、`directTauri=NOT_EXECUTED`、`mainBridge=ACCEPTED`、`folioStorage=OK`、`folioIndexedDb=OK/AVAILABLE`、`bridgeAbsent=OK`。
- 最终产物已重建：NSIS `MyLike-2.3.2-win-x64-setup.exe` **7,240,432 字节**（SHA-256 `f59f8f68253b28553829f1ea7fe884985f026ed7028be5b9bcac6f05869b3b45`）；便携 `MyLike-2.3.2-win-x64-portable.exe` **28,466,688 字节**（SHA-256 `6d4b0d39e088d540a606c0d612949a42fb8004b3b2015342cb7b6431ae5540b3`）。
- 同一份 release 通过 `tauri-smoke`、`frame-smoke`、`stream-smoke`、`local-media-smoke`、`folio-smoke`、`update-smoke`；512 MiB Range 宿主内存增长 0.9 MiB，WM_CLOSE 优雅退出，PDF/旧库/查询/本地播放/封面/Folio 全通过。
- 物理键盘在可见桌面通过：Ctrl+= `1.0→1.1→1.25`、Ctrl+- `→1.1`、Ctrl+0 `→1.0`，全部持久化。
- 真实更新检查仍为 `2.3.2→2.3.2 / available=false`，下载安装闭环保持阻塞。发布策略已于 2027-01-01 定为**一次性替换、不保留 Electron**；发布版本已定 **2.4.0**（2027-01-01 确认）。
- 2027-01-01：版本定 **2.4.0**（`tauri.conf.json` / `src-tauri/Cargo.toml`）；写回关闭提示改用 TaskDialog（`后台继续进行` / `关闭本次同步`，ESC/关窗=继续后台），`scripts/dialog-smoke.ps1` 三项通过；真实账号写回归通过（含作品级 收藏→读回→取消→读回）。2.4.0 发版候选：NSIS `7,229,886` 字节 SHA-256 `9d2f566e2c1c34553a2972086c122db73a531d2a200a5e1bff90aa10ef304362`，便携 `28,559,872` 字节 SHA-256 `9d7aebf51b617cb59a757f77526965411e92b9e801748ae78c2a22da0dd7033d`；打包版 6 项冒烟 + dialog-smoke 全过。详见 `s5b-handoff.md` §17.8。
- 五 crate `11 + 15 + 69 + 200 + 76`、desktop **9** 条测试、check/build 通过。详见 `docs/rust-migration/s5b-handoff.md` §17。
