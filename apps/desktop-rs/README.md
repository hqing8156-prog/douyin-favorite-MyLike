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
