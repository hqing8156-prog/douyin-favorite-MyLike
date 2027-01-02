<div align="center">

<img src="apps/desktop/assets/icon.svg" width="120" alt="MyLike Logo" />

# MyLike

**把喜欢，再喜欢一遍。**

一个回看抖音喜欢与收藏的 Windows 桌面应用。

上游原版的收藏夹与云端保持一致；本仓库新增了只保存在本机的收藏夹，可按需写回抖音，并提供 AI 自动分类。

> **v2.4.0 起使用 Rust / Tauri 新外壳**：登录态无法从旧版 Electron 迁移，首次启动请在「账号」里重新扫码登录；本地数据库、已缓存的封面与下载的文件都不受影响。

[![Release](https://img.shields.io/github/v/release/hqing8156-prog/douyin-favorite-MyLike?style=flat-square&color=ff5c8a)](https://github.com/hqing8156-prog/douyin-favorite-MyLike/releases/latest)
[![Windows x64](https://img.shields.io/badge/Windows-x64-5865f2?style=flat-square)](https://github.com/hqing8156-prog/douyin-favorite-MyLike/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-6bb99b?style=flat-square)](LICENSE)

[![Stars](https://img.shields.io/github/stars/hqing8156-prog/douyin-favorite-MyLike?style=flat-square&logo=github&label=Stars&color=f5c451)](https://github.com/hqing8156-prog/douyin-favorite-MyLike/stargazers)
[![Forks](https://img.shields.io/github/forks/hqing8156-prog/douyin-favorite-MyLike?style=flat-square&label=Forks&color=8ba6fa)](https://github.com/hqing8156-prog/douyin-favorite-MyLike/forks)
[![Downloads](https://img.shields.io/github/downloads/hqing8156-prog/douyin-favorite-MyLike/total?style=flat-square&label=Downloads&color=ff5c8a)](https://github.com/hqing8156-prog/douyin-favorite-MyLike/releases)

[下载应用](https://github.com/hqing8156-prog/douyin-favorite-MyLike/releases/latest) · [功能特性](#功能特性) · [界面预览](#界面预览) · [反馈问题](https://github.com/hqing8156-prog/douyin-favorite-MyLike/issues)

</div>

## 界面预览

> 截图为示例数据，不包含真实账号、作品或收藏夹信息。

<table width="100%">
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="assets/readme/likes-preview.webp" alt="喜欢的内容" width="100%" />
      <br />
      <sub><b>喜欢的内容</b> · 按类型、时长与年月筛选，支持多种排序</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="assets/readme/dashboard-preview.webp" alt="仪表盘" width="100%" />
      <br />
      <sub><b>仪表盘</b> · 收录统计、收录足迹与喜欢的作者</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="assets/readme/ai-classify-preview.webp" alt="AI 自动分类" width="100%" />
      <br />
      <sub><b>AI 自动分类</b> · 勾选目标收藏夹，AI 自动归类，可同时归入多个</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="assets/readme/local-folders-preview.webp" alt="本地收藏夹管理" width="100%" />
      <br />
      <sub><b>本地收藏夹管理</b> · 在收藏夹列表里新建、改名或删除</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="assets/readme/writeback-preview.webp" alt="写回云端" width="100%" />
      <br />
      <sub><b>写回云端</b> · 选择范围，把本机新增的收藏夹和作品补写到抖音</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="assets/readme/cabinets-preview.webp" alt="收藏柜与抽屉" width="100%" />
      <br />
      <sub><b>收藏柜与抽屉</b> · 把相关收藏夹收进抽屉，合并浏览、搜索与播放</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="assets/readme/bookshelf-preview.webp" alt="文字作品书架" width="100%" />
      <br />
      <sub><b>文字作品书架</b> · 打开过的文字作品摆上 Folio 的 3D 书架</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="assets/readme/book-reader-preview.webp" alt="双页阅读" width="100%" />
      <br />
      <sub><b>双页阅读</b> · 文字作品以 Folio 的双页书籍排版阅读</sub>
    </td>
  </tr>
</table>

## 下载

**[下载最新版 · Windows x64](https://github.com/hqing8156-prog/douyin-favorite-MyLike/releases/latest)**

本仓库仅提供 Windows x64 版本；下载与问题反馈请以本仓库的发布页和 Issues 为准。

所有版本都兼容本地数据，首次启动会自动升级上游的数据库。升级前请退出旧版，再使用新版 EXE；数据库升级是单向的，升级后旧版无法再打开该数据目录。旧 WPF 版的数据与登录态不迁移，首次使用新版需重新登录和采集。

2.4.0 起支持应用内检查更新：安装版下载 setup 安装包并在退出后静默安装，便携版下载新的便携程序并在退出后启动。从 2.3.2（Electron 外壳）升级时，旧版内更新在下载完成后不会自动拉起安装程序，此时手动运行 `%APPDATA%\MyLikeElectron\updates\MyLike-2.4.0-win-x64-setup.exe`（或到发布页重新下载 2.4.0 安装包）完成安装即可。新安装包默认装到 `%LOCALAPPDATA%\MyLike`，安装向导中可改选目录，也不会自动卸载旧版「MyLike 2.3.2」，装好后可在系统「应用」里手动卸载旧版。登录态不随外壳迁移，首次启动新版需重新扫码，`%APPDATA%\MyLikeElectron` 中的本地数据不受影响。

## 本地数据与升级

本地数据保存在 `%APPDATA%\MyLikeElectron`，数据库随版本自动升级，原有的账号、喜欢、收藏与收藏夹记录都会保留。当前版本把本地数据库升级到 v30。`works` 表新增以下字段：

| 字段 | 内容 | 用途 |
| --- | --- | --- |
| `authorUrl` | 作者主页链接 | 点击作者名时优先打开已保存的链接，不再依赖实时解析 |
| `durationMs` | 作品时长（毫秒） | 按时长筛选作品、仪表盘统计 |
| `awemeType` | 作品类型标识 | 区分视频、图集与文字作品 |
| `diggCount` | 作品点赞量 | 喜欢列表可按点赞量排序 |
| `unavailableAt` | 确认不可访问的时间 | 记录详情接口明确确认作品不可访问的时间；可在设置中自动隐藏这类作品 |
| `unavailableCoverCached` | 不可访问时是否已有封面缓存 | 设置为保留已缓存封面的不可访问作品时，用于判断是否显示 |

数据库还会保存抽屉与收藏夹的归组、抖音合集来源及导入内容来源，并保留播放队列位置；这些记录用于区分本地导入内容和抖音云端收藏。v25–v30 新增了“复检不可见”和“补齐点赞顺序”的断点记录，以及本地视频夹的扫描结果（`local_works` 表，按作品保存视频分段、图片组、文字作品路径和封面路径，v30 起支持本地文字作品），并在抽屉上标记本地视频夹。封面、时长和作者信息补全任务会保存进度，方便中断后继续处理。不可访问状态只在平台明确返回作品不可访问时记录；普通请求失败或需要验证不会据此隐藏作品。

升级只会新增空字段，不会自动为旧作品拉取数据。需要补齐时，任选一种方式：

- **重新扫描喜欢与收藏**：对已有账号执行“更新顶部”和“向下采集”，再次采集到旧作品时会在写入时刷新记录，同时补齐作者主页链接、时长、作者id、封面、点赞量与类型，适合一次性迁移历史数据。
- **只补缺失字段**：在“设置 → 备份与维护”点击“同步视频时长”补齐视频时长，自动剔除已确认不可访问的不可见作品；“补全作者 ID”会扫描作者 ID、封面、时长、点赞量或主页链接，列出缺作者 ID、缺封面、缺视频时长、缺点赞量的分项统计，并自动剔除已确认不可访问的不可见作品。“补齐缺失封面”会保存处理成功采集且本地还没有封面作品的封面，“补齐点赞顺序”从头读取抖音喜欢列表，补齐缺失的点赞顺序，“复检不可见”逐条重新读取已标记为不可见作品的详情，恢复可见的作品会清除不可见标记并重新导入列表，仍不可见的保留标记；以上任务都支持停止，并会保存断点续跑。

数据库升级是单向的：新版本打开过数据后，旧版本将无法再读取同一数据目录。升级前请备份 `%APPDATA%\MyLikeElectron`。

### 为什么要保存封面和作者信息

抖音返回的封面图片地址是带签名的 CDN 链接。视频封面的签名有效期很长（约到 2036 年），但图集和图文作品的封面签名只有约两周；过期后 CDN 会拒绝旧地址，列表封面就会变成空白，而作品本身通常还能正常访问。

对于仍可访问的作品，可以通过详情接口重新换取带新签名的封面地址，但只能逐条限速请求，容易触发平台限制或登录验证；如果作品已被删除或设为仅作者可见，详情接口只会返回不可访问，封面就再也拿不到了。因此应用会在封面链接仍然有效时就把图片保存到本地封面缓存目录（默认随应用数据保存，可在“设置 → 数据与存储”自定义）：浏览列表时按需缓存，启动后以及采集/更新保存作品后也会自动预缓存即将过期的封面。本地缓存文件按忽略签名参数的地址命名，数据库里保存的作品封面会自动命中本地图片，之后即使远程链接过期也照常显示。

已经过期且本地没有缓存的封面无法直接补回，可在“设置-通用-自动过滤不可见作品”将其隐藏，其余作品仍在但本地没有封面缓存的作品可在“设置 → 备份与维护”点击“补齐缺失封面”，通过详情接口为仍可访问的作品换取新签名并立即缓存；已不可访问的作品会记为失败。

作者信息也是一样：采集时会一并保存作者 ID 和作者主页链接。这样即使作品之后在抖音上失效（删除或设为仅作者可见）、无法再读取详情，仍然可以点击作者名进入作者主页。

## 功能特性

- **喜欢与收藏**：增量采集、断点续采、单独同步收藏夹内容与按夹浏览；AI 分类前实时核实收藏夹列表；播放中收藏、多选加入收藏夹及新建收藏夹。
- **AI 整理**：可将喜欢作品添加到选中的收藏夹，或将已收藏作品分类到收藏夹；文案超过200字的作品仅归入已存在的“文学”收藏夹，或在创建列表中填写“文学”时归入对应收藏夹，不会自动创建；分类前核实远端收藏夹，只有明确勾选并填写逗号分隔的名称后才会创建私密 AI 收藏夹，同名收藏夹会复用；同一作品可归入多个收藏夹。
- **同步整理**：单条或批量取消抖音点赞、收藏，平台确认后同步更新本地记录。
- **收藏柜与抽屉**：把已有收藏夹归到抽屉中、新建纯本地抽屉或导入合集链接；抽屉可有自己的作品，也可组合多个收藏夹进行并集/交集/全集浏览、搜索、播放或下载。抖音合集链接输入框点击enter会默认列出用户收藏合集等待批量导入合集为本地抽屉，并在之后更新以补入新增作品。抽屉和导入内容只保存在本机，不会自动写入抖音云端；删除抽屉不会删除原收藏夹或作品。
- **本地视频夹**：在“收藏柜 → 新建抽屉 → 导入本地视频夹”选择本机文件夹，每个文件夹生成一个抽屉、二级文件夹作为子收藏夹；文件名按“作者名（作者id）-标题”解析，文件名中的日期作为发布时间；同名编号视频合并为一个作品按顺序播放，图片按图集分组。之后可点“更新本地文件夹”重新扫描新增、删除和重新分组的作品；移除本地视频夹只删除应用内记录，磁盘上的原始文件保留。
- **随手找到**：标题 / 作者搜索，类型、可自定义分钟阈值的视频时长与年月筛选，喜欢、收藏与抽屉合集均可按发布时间 / 点赞时间 / 点赞量 / 时长排序，排序支持升序/降序，触底自动加载，长列表流畅浏览。
- **沉浸回看**：顺序 / 洗牌、断点续播、视频 / 图集 / 实况原声混音、文字作品阅读器、弹幕、播放器内评论、倍速、全屏、清屏、播放列表与自定义快捷键。
- **本地视频转写**：播放器底部点击转写按钮，优先提取视频内嵌字幕轨；烧录在画面上的字幕由本机 OCR 与 SenseVoice 语音识别并行识别，并按音视频流起始时间和时间段对齐。点开新视频的转写会中断上一个任务；被中断的视频会保留已完成的识别片段，切回后从未完成的音频窗口继续，不用从头再来。首次使用可在设置 → 通用中一键下载 SenseVoiceSmall 模型（约 240 MB）。本机 OCR 使用 ONNX Runtime 与 PP-OCRv4 模型，安装包默认不捆绑这两项资源（缺少时转写自动只用 SenseVoice 语音识别）：把 `onnxruntime.dll` 放到安装目录（或 `ocr/models`），把 `ch_PP-OCRv4_det_infer.onnx`、`ch_PP-OCRv4_rec_infer.onnx`、`ppocr_keys_v1.txt` 放到安装目录的 `ocr/models`，重启应用即自动启用字幕 OCR，无需配置环境变量。
- **边采边看**：后台采集或取消点赞、收藏时继续播放，任务进度和异常集中管理，统一核验登录、喜欢与收藏状态。
- **本地管理**：多账号隔离、账号改名与删除、批量整理与关键操作自动备份。
- **旧作品时长补全**：设置 → 备份与维护中可批量读取当前账号缺失时长的视频详情（不含图集、文字），已确认不可见的作品会被跳过，支持查看进度、停止及断点续同步。
- **不可访问作品管理**：平台明确返回作品已删除、仅作者可见或下架时记录状态；可在设置中自动隐藏不可访问作品，并选择是否保留仍有本地封面缓存的条目。临时请求失败、登录验证或平台限流不会被当作作品不可访问。
- **点赞顺序与可见性复检**：设置 → 备份与维护中，“补齐点赞顺序”从头读取抖音喜欢列表补齐缺失的点赞顺序，完整遍历后自动检查队尾作品并更新不可见状态；“复检不可见”逐条重读已标记不可见作品的详情，恢复可见的作品会清除标记并重新导入列表。两者都支持停止与断点续跑。
- **作者 ID 补全**：设置 → 备份与维护中可为当前账号喜欢与收藏里缺少有效作者 ID、封面、时长、点赞量或主页链接的作品（含视频、图集、文字）批量读取详情，支持查看进度、停止及断点续跑。
- **作者主页链接**：导入新作品时一并保存作者主页链接，点击作者名时优先打开已保存的链接；旧作品可通过重新扫描喜欢与收藏，或“补全作者 ID”补齐。
- **按你的习惯**：深浅主题、界面缩放、窗口记忆、播放偏好，以及支持按年下钻到月份的内容仪表盘。

### 收藏柜与抽屉

从左侧进入“收藏柜”，点“新建抽屉”后可选择已有收藏夹，或创建一个纯本地容器。已有收藏夹可作为抽屉本体，也可作为子收藏夹加入另一个抽屉；每个收藏夹一次只能归入一个抽屉，抽屉不能互相嵌套。点击编辑卡片右上方出现x以便删除抽屉，也可点击合集名字来编辑，不会创建或修改抖音收藏夹。

打开抽屉会合并显示抽屉本体与子收藏夹里的作品，可在合并结果中搜索；独有内容、并集/交集/全集操作出现的内容都提供类型、视频时长、年月筛选，支持按发布时间 / 点赞时间 / 点赞量排序，以及播放、批量整理或下载；也可以进入单个子收藏夹查看。把收藏夹从抽屉移出，只解除归组关系，不删除收藏夹或作品；删除抽屉同样保留原收藏夹和作品。抽屉中的作品收藏和写回行为仍按对应收藏夹的本地 / 云端设置处理。

新建抽屉时还可粘贴抖音合集链接，或使用“收藏 → 合集”页面链接查看并勾选已收藏的合集，逐个导入为本机抽屉。导入会在后台分页进行，可停止、查看进度并重试失败项；以后可更新合集，把新增作品补进原抽屉。合集导入的作品只保存在本机，不会自动加入抖音收藏或参与云端写回，也不会计入云端收藏数量。

在“新建抽屉”中切换到“导入本地视频夹”，选择本机的一个或多个文件夹即可把本地视频和图片整理成抽屉：每个文件夹生成一个抽屉，二级文件夹作为子收藏夹；文件名按“作者名（作者id）-标题”解析，不符合该格式时整个文件名作为标题，文件名中的日期用作发布时间；同名编号视频合并为一个作品按顺序播放，图片按图集分组。本地视频夹中的作品直接在本机播放，不会加入抖音收藏或参与云端写回。点击抽屉中的“更新本地文件夹”会重新扫描原始文件夹，刷新新增、删除和重新分组的作品；移除本地视频夹只删除应用内记录，磁盘上的原始文件保留。

## 相比上游的改动

本仓库是上游项目的延续分支，版本号独立维护。上游原版把收藏夹与云端保持一致；本仓库在此基础上增加了只保存在本机的收藏夹，并按需写回。主要改动如下：

| 能力 | 说明 |
| --- | --- |
| **AI 自动分类** | 接入 DeepSeek / 硅基流动；配置硅基流动 Key 并安装 FFmpeg 后会抽取视频关键帧，结合文案与短标题视频语音转文字自动归类；分类前实时核实远端收藏夹，同名收藏夹复用，同一作品可归入多个收藏夹 |
| **仅保存在本机的收藏夹** | 上游原版的收藏夹与云端一致；本仓库可新建只存在于本机的收藏夹，默认不写回云端，不影响抖音上的收藏夹 |
| **按需写回抖音** | 需要时在收藏页选择范围写回；弹窗只列出数量不一致或仍有待写回改动的收藏夹，只处理所选范围，核对并补写云端缺少的作品，不可见作品跳过并在结果中统计；可点开单个收藏夹只读核对本地与云端的差异（本地有、云端无 = 将补写；云端有、本地无 = 不会删除） |
| **本地收藏夹管理** | 管理弹窗支持新建、改名、删除；本地创建的收藏夹只影响本机，已关联云端的收藏夹改名或删除会同步到抖音，删除只移除分组及其关联，作品仍保留在默认收藏列表 |
| **本地视频夹** | 从本机文件夹生成抽屉，直接播放本地视频或浏览图片图集；只保存在本机，可重新扫描文件夹 |
| **本机视频转写** | 内嵌字幕优先；烧录字幕由本机原生 PP-OCRv4（ONNX Runtime）与 SenseVoice 语音并行识别，OCR 资源缺失时自动回退为纯语音 |
| **不可访问作品与点赞排序** | 记录平台明确确认不可访问的作品并可自动隐藏；喜欢、收藏与抽屉都支持按点赞量、点赞时间与发布时间排序 |
| **作者名快捷操作** | 播放页左键作者名打开主页，右键复制作者名称 |
| **作品链接快捷打开** | 文字作品正文（单页与 Folio 双页）和播放器文案里的链接（`http` / `https` / `www.`）会自动识别，Ctrl+点击在系统默认浏览器打开，应用窗口不跳转；普通文字仍可正常选中与复制 |
| **封面本地缓存** | 浏览时按需下载封面；启动时及采集/更新保存作品后会自动把即将过期的封面（图集与图文签名约两周）预缓存到本机，避免链接过期后列表空白或必须逐条请求详情接口；缓存目录可在“设置 → 数据与存储”自定义 |
| **诊断日志** | 分类、收藏与同步的请求和结果写入日志文件，便于定位问题 |

播放器内嵌评论与回复、喜欢与收藏采集等能力与上游保持一致。

### 来自上游的基线

喜欢与收藏采集、断点续采、按夹浏览、取消点赞 / 收藏、搜索筛选、播放器（顺序 / 洗牌、倍速、全屏、清屏、播放列表、自定义快捷键）、多账号隔离等功能沿用上游实现。

## 快速上手

1. **添加账号并登录**：在应用打开的抖音窗口中完成扫码登录，身份核验成功后窗口自动收起。
2. **收录内容**：喜欢与收藏统一使用“更新顶部、向下采集、停止”：获取新内容、继续历史采集或保存进度停止；收藏页还可单独“同步收藏夹”及其中的作品，按夹浏览。播放页收藏夹选择列表使用本机已同步的数据；开启云端写回时，保存会核验云端，关闭时新增和新建只记录在本机（移出已有云端收藏夹关联仍会同步移除）。若刚在抖音新增收藏夹，先点“同步收藏夹”刷新列表。默认关闭“允许同步本地收藏夹到抖音”：播放页的收藏、新建收藏夹和 AI 分类结果都只记录在本机，不修改抖音。开启后，播放页收藏会按平台确认同步到云端；从收藏页点击“写回云端”可把尚未同步的本机改动（默认收藏、AI 分类结果、新建收藏夹及夹内作品）写到抖音，弹窗只列出本地与云端数量不一致或仍有待写回改动的本地收藏夹，可选择默认收藏列表和要写回的收藏夹（支持全选）。只处理所选范围，其他改动保留；写回已同步收藏夹时会核对作品，并补写本地存在、云端缺少的内容，核对本身不会删除云端作品，遇到不可见作品会跳过并在结果中统计；点收藏夹右侧的“差异”可只读核对具体作品（本地有、云端无 = 将补写；云端有、本地无 = 不会删除）。可用“同步收藏夹”重新拉取云端收藏夹内容。可在“管理本地收藏夹”中新建、改名或删除收藏夹：本地创建的夹只影响本机；已关联云端的夹改名或删除会同步到抖音，删除只移除分组及其关联，作品仍保留在默认收藏列表。AI 分类前会先核实抖音收藏夹列表。
3. **开始回看**：直接点播，或在筛选范围内顺序 / 洗牌播放。清屏时按 Esc 或清屏快捷键退出，默认 H，可在设置修改。
4. **补齐旧作品数据**：升级后旧作品缺少时长、封面或作者主页链接时，重新执行一次“重新扫描列表”即可在采集时刷新旧记录。喜欢页的“向下采集”继续未完成的历史采集或从已保存位置采到末尾，“重新扫描列表”从列表头完整重扫并补齐字段、重新收录之前从本地移除但云端仍有的作品，不删除本地已有作品；收藏页的“更新顶部”只收录新收藏，“向下采集”和“重新扫描列表”都执行完整收藏同步，会按云端结果移除本地有、云端没有的收藏夹成员（本地手动新增且尚未写回的除外）。采集完成后也可在“设置 → 备份与维护”点击“补齐缺失封面”“同步视频时长”“补全作者 ID”“补齐点赞顺序”“复检不可见”补齐遗漏的视频。时长同步仅处理当前账号已收录且缺少时长的视频，不含图集与文字，已确认不可见的作品会被跳过；手动停止、遇到平台限制或应用中断后，任务会保存断点，稍后点击“继续同步时长”即可续跑。

任务受阻时，到“连接与任务”点击“核验状态”，查看绿色正常、黄色不明确或红色异常及对应建议。需要登录或验证时会打开抖音窗口，完成后自动收起；核验不会自动恢复已停止的任务。更多操作见应用内的「使用教程」与「常见问题」。

本地数据保存在 `%APPDATA%\MyLikeElectron`。本地删除与远端取消点赞、收藏是不同操作，远端取消前会要求确认；取消收藏会移除全部收藏夹关联，喜欢记录保留。

## 开发

当前版本使用 **Tauri 2 + WebView2（Rust）+ TypeScript / React + SQLite**：React 前端仍由 Vite 构建，外壳、主进程与业务逻辑在 [`apps/desktop-rs/`](apps/desktop-rs/)。Electron 版源码、测试和构建流程保存在 [`legacy/`](legacy/) 与 `apps/desktop/package.json`，不再用于发行版。需要 Node.js 24.12+、pnpm 11.22、Rust MSVC 工具链（`stable-x86_64-pc-windows-msvc`）与 Tauri CLI 2.13。

### 1. 让终端找到 cargo

Rust 安装后需把 `%USERPROFILE%\.cargo\bin`（Git Bash 为 `~/.cargo/bin`）加入 PATH，否则执行 `cargo` 会报 `command not found`。

当前 Git Bash 会话临时生效：

```bash
export PATH="$HOME/.cargo/bin:$PATH"
```

永久生效（PowerShell，执行后**重开终端**）：

```powershell
[Environment]::SetEnvironmentVariable("Path", [Environment]::GetEnvironmentVariable("Path", "User") + ";$env:USERPROFILE\.cargo\bin", "User")
```

若尚未安装 Tauri CLI：`cargo install tauri-cli --version "^2.13" --locked`。

### 2. 启动调试

调试入口已不是 `pnpm dev`，而是 `cargo tauri dev`（或 `cargo run -p mylike-desktop`，两者均为 dev 模式）。Tauri 直接读取构建好的前端 `apps/desktop/out/renderer`，没有 Vite 热更新：只改 Rust 代码可直接启动；改了 React/TSX 要先重建前端。

以 Git Bash 为例，按本机 VS Build Tools、Windows SDK 与磁盘路径替换下列值（也可在 `vcvars64.bat` 环境中打开终端；MSVC 的具体说明见 [`apps/desktop-rs/README.md`](apps/desktop-rs/README.md)）：

```bash
export RUSTUP_TOOLCHAIN="stable-x86_64-pc-windows-msvc"
export PATH="/d/VS2022/BuildTools/VC/Tools/MSVC/14.44.35207/bin/HostX64/x64:/c/Program Files (x86)/Windows Kits/10/bin/10.0.26100.0/x64:$HOME/.cargo/bin:$HOME/.workbuddy/binaries/mingw64/bin:$PATH"
export INCLUDE='D:/VS2022/BuildTools/VC/Tools/MSVC/14.44.35207/include;C:/Program Files (x86)\Windows Kits\10\Include\10.0.26100.0\ucrt;C:/Program Files (x86)\Windows Kits\10\Include\10.0.26100.0\um;C:/Program Files (x86)\Windows Kits\10\Include\10.0.26100.0\shared;C:/Program Files (x86)\Windows Kits\10\Include\10.0.26100.0\winrt'
export LIB='D:/VS2022/BuildTools/VC/Tools/MSVC/14.44.35207/lib/x64;C:/Program Files (x86)\Windows Kits\10\Lib\10.0.26100.0\um\x64;C:/Program Files (x86)\Windows Kits\10\Lib\10.0.26100.0\ucrt\x64'
export CARGO_TARGET_DIR="D:/cargo-target/mylike-desktop-rs"

cd apps/desktop-rs/src-tauri
cargo tauri dev
```

若编译时出现 `failed to remove file ... MyLike.exe` / `拒绝访问 (os error 5)`，说明上一次启动的 `MyLike.exe` 仍在运行、占用了可执行文件；先正常关闭应用窗口（或结束 `MyLike` 进程），再重新执行 `cargo tauri dev`。

改了前端时，先在 `apps/desktop` 重建 `out/renderer`，再启动上面的 `cargo tauri dev`：

```bash
cd apps/desktop
pnpm install --frozen-lockfile
pnpm exec electron-vite build --config electron.vite.tauri.config.ts
```

其中 `electron.vite.tauri.config.ts` 是带 `renderer: { build: { emptyOutDir: false } }` 的临时构建配置（避免 Vite 清空 `out/renderer/folio` 触发批量删除守卫），完整内容见 [`docs/rust-migration/s5b-handoff.md`](docs/rust-migration/s5b-handoff.md) §9。

调试辅助环境变量：`MYLIKE_TRACE=1` 将命令分发与协议请求输出到 stderr；`MYLIKE_USER_DATA=<目录>` 使用独立数据目录，不改动真实的 `%APPDATA%\MyLikeElectron`；`MYLIKE_HEADLESS=1` 用于无头验收。例如 `MYLIKE_TRACE=1 MYLIKE_USER_DATA="D:/mylike-dev/user-data" cargo tauri dev`。

桌面壳默认启用原生 OCR（`mylike-app` 的 `native-ocr` feature，动态加载 `onnxruntime.dll`）。开发调试时把 `onnxruntime.dll` 与三份 PP-OCRv4 模型按上文放进可执行文件目录或其 `ocr/models`，或用 `MYLIKE_ONNXRUNTIME_DLL`、`MYLIKE_OCR_MODEL_DIR` 指定；需要回退到 Node/CLI OCR 时可配置 `MYLIKE_OCR_WORKER_SCRIPT` / `MYLIKE_OCR_BINARY`。默认单测不启用 `native-ocr`，需要时给 `mylike-services` / `mylike-app` 加 `--features native-ocr`。

### 3. 测试与打包

```bash
# Rust 全量测试（在 apps/desktop-rs 目录）
cargo test -p mylike-core -p mylike-storage -p mylike-douyin -p mylike-services -p mylike-app -p mylike-desktop

# 生成 Windows 发行包（NSIS 安装器 + 便携版）
node apps/desktop-rs/scripts/package.mjs
```

## 免责声明

- 本项目用于个人学习与账号内容整理，与抖音 / 字节跳动无关联，未经其授权或背书。
- 请仅访问和整理本人账号或已获授权的数据，遵守适用法律法规、平台服务条款及内容权利人的合法权益。请勿用于未经授权的采集、侵权传播或其他滥用行为。
- 视频、图片、音乐等内容的权利归原权利人所有；本地收录不代表获得转载、传播或其他使用授权。
- 平台接口、访问限制或内容状态变化可能导致功能不可用、采集不完整。请自行备份重要数据，并在批量取消点赞等操作前确认账号和范围。
- 软件按现状提供，不保证持续可用或适用于特定用途。在适用法律允许的范围内，作者不承担因使用本软件产生的账号限制、数据丢失等损失责任；具体以 [MIT License](LICENSE) 的担保与责任条款为准。

## 许可证

本项目采用 [MIT License](LICENSE)，第三方组件保留各自的版权和许可证，相关声明随发行包提供。
