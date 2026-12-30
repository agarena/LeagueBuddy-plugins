# NOTICE

本插件（LeagueBuddy 内置插件 `lb-music` / 音乐播放器）是 **Mineradio** 的衍生作品，依据 GNU General Public License v3.0（`GPL-3.0-only`）发布。完整许可证见同目录 `LICENSE`。

## 上游项目

- **Mineradio** — 作者 XxHuberrr，许可证 `GPL-3.0-only`
  - 源码地址：https://github.com/XxHuberrr/Mineradio
  - 本地代码来源：`D:\projects\tools\LeagueBuddy-plugins\lb-music\Mineradio`
  - 本插件将 Mineradio 精简后整体植入 LeagueBuddy 插件：
    - `server/mineradio-core.cjs`：裁剪自原版 `server.js`，保留网易云音乐、QQ 音乐、汽水音乐三个平台的搜索、歌单、专辑、歌手、评论、播放地址解析（网易云 5 档音质、QQ 4 档音质与 vkey/探测、汽水原版音质与解密）、试听检测、同曲兜底、歌词、封面/音频代理、登录态与会员判定等原版逻辑与路由；删除酷狗、Spotify、播客/DJ 分析、Cuefield、更新检查、天气电台、节拍磁盘缓存、听歌报告、登录彩蛋门、静态文件服务等与插件无关内容。
    - `server/qq-vip-api.js`、`server/qishui-api.js`、`server/qishui-qr-login.js`、`server/qishui-audio-decryptor/`、`server/qishui-auth-v6/`：原版随附模块（汽水音乐相关模块及资源按用户要求保留；`qishui-api.js`、`qishui-auth-v6.js`、`qishui-audio-decryptor/`、`qishui-auth-v6/` 保持上游实现）。
    - `server/qishui-qr-login.js` 仅把原版依赖 Electron 的 `qishui-auth-v6` 运行时改为宿主桥接适配器 `server/qishui-host-auth.cjs`，扫码登录状态机与路由行为保持原版。
    - `electron/plugins/auth-window.js` 新增 `mode: 'qishui'`：把原版 `qishui-auth-v6.js` 的隐藏 BrowserWindow + 隔离 session + bdms.js 签名请求运行时移植到宿主进程（动作 `create` / `check` / `clear`），用于插件子进程无法创建 Electron 窗口的场景。
    - `ui/`：原版 `public/` 前端资源（HTML/CSS/JS/视觉预设/字体等）整体植入，另有 `ui/lb/` 宿主适配薄层（fetch/存储/desktopWindow shim、三入口同步、裁减功能隐藏与主题）。
  - 原版视觉预设（emily专辑封面、滚筒、星球、虚空、唱片、星河、安魂、音域回响 Sonic-Topography、月蚀圣环、雨幕霓虹、折光蝶群、深海绽放）随原版前端资源一并保留；「音域回响 Wallpaper Engine」依赖本机 Wallpaper Engine 运行时，未迁移。

## 对上游代码的修改

1. 移除与音乐播放器插件无关的模块与界面入口：酷狗、Spotify、播客/DJ 分析、Cuefield AutoMix、本地曲库、内置歌单、更新检查、天气电台、壁纸引擎、桌面歌词、托盘、全局快捷键、系统内存、登录彩蛋门、听歌报告、节拍磁盘缓存、静态文件服务。
2. 重构服务端接入：去掉 `D:\MineradioCache`、`%APPDATA%\Mineradio`、程序目录 `.cookie` / `.qq-cookie` / `.qishui-cookie` 等固定路径与 `0.0.0.0:3000` 监听；改为插件内 `server/` 模块，仅监听 `127.0.0.1` 随机端口，强制 token 鉴权与 CORS 预检，所有写入限定在宿主注入的 `data/` 与 `cache/` 目录（`LB_PLUGIN_DATA_DIR` / `LB_PLUGIN_CACHE_DIR`）。
3. Cookie 存储位置改为 `<data>/cookies/netease.cookie`、`qq.cookie`、`qishui.cookie`；汽水 token 指向 `<data>/qishui-token.json`；汽水扫码配置指向 `<data>/qishui-qr-login.json`。
4. 新增 `server/app.cjs` 宿主桥接层与 `server/lb-bridge.cjs`：提供 `/api/lb/storage`（旧 `settings.json` / `visual.json` / `recent.json` 与原版 localStorage 键值双向迁移兼容）、`/api/lb/auth/open|clear`、`/api/lb/lyric-cache`、`/api/lb/fx-autosave`、`/api/player/*` 三入口播放状态镜像、旧版 `/api/image` 缓存兼容代理；登录结果通过 `ui-event` 广播 `auth.login` / `auth.changed`。
5. 对随包分发的 **NeteaseCloudMusicApi** 做了两处最小补丁（见下文）：`main.js` 与 `util/request.js` 不再使用系统临时目录 `os.tmpdir()`，改为读取环境变量 `LB_NETEASE_TMP_DIR`（由插件后端指向 `<cache>/netease-tmp`），避免向插件目录之外落盘。
6. 原版 `qishui-auth-v6.js` 依赖 Electron；插件后端无法创建窗口，因此在 `electron/plugins/auth-window.js` 中实现等价的 `qishui` 模式运行时，插件侧 `server/qishui-host-auth.cjs` 通过宿主 `auth.openWindow` 调用。原版 `qishui-auth-v6.js` 文件仍随插件保留。

## Listen1 底座（前端二次开发来源）

自本阶段起，插件 widget / panel 前端底座改用 **Listen 1**（MIT License，Copyright (c) 2016 Listen 1），源码副本位于 `ui/app/`（保留原 `LICENSE` 文件于 `ui/app/LICENSE`）。原始项目：https://github.com/listen1/listen1_chrome_extension 。

二次开发点：

- 仅保留 front 播放模式（去掉 Chrome 扩展 / Electron 依赖与 background 模式）。
- 平台 provider 改为只保留网易云（`netease`）、QQ 音乐（`qq`）与汽水音乐（`qishui`），全部改为调用本插件后端 `/api/*`（不直连外部平台域名），封面/头像走 `/api/cover`，音频地址走 `/api/audio` 本地代理。
- 新增 `ui/app/lb-bridge.js`：宿主 SDK 初始化、surface 判定、`localStorage` shim（内存 + `/api/lb/storage` 同步）、主题变量下发、`backend.event` 透传。
- 新增 `ui/app/lb-sync.js`：widget / panel 与 `/api/player/*` 的双向状态同步（owner claim/heartbeat/release、队列/曲目/进度/播放模式/音量镜像）。
- 新增 `ui/app/lb-theme.css`：LeagueBuddy 主题与 widget（420×100 紧凑横条）/ panel（1060×660）布局适配；图标字体按插件 CSP 内嵌为 data URL。
- 本阶段未接入 Listen1 自带登录弹窗（登录按钮已隐藏/禁用），登录界面与扫码/窗口登录留待下一阶段。

## 第三方库

- **Listen 1** — MIT License，Copyright (c) 2016 Listen 1（前端资源位于 `ui/app/`，许可证见 `ui/app/LICENSE`）。
- **NeteaseCloudMusicApi 4.32.0** — MIT License，作者 binaryify（`node_modules/NeteaseCloudMusicApi`）。随包附带其运行时依赖闭包（含 axios、crypto-js、express、node-forge、qrcode、pac-proxy-agent 等），各包许可证见对应 `package.json`。
- **qrcode** — MIT License（随 NeteaseCloudMusicApi 依赖闭包附带；用于生成汽水登录二维码 data URL）。
- **Three.js r128** — MIT License（原版前端资源 `ui/vendor/three.r128.min.js`）。
- **gsap / music-tempo** — 原版前端资源随包保留，许可证见 `ui/vendor/music-tempo.LICENCE` 与对应包。
- **pngjs**（仅开发脚本 `scripts/make-icon.cjs` 使用，随 NeteaseCloudMusicApi 依赖闭包附带）— MIT License。

## 第三方服务声明

本插件可能与网易云音乐、QQ 音乐、汽水音乐等第三方音乐服务进行用户自有账号相关的本地客户端交互。本插件不是任何音乐平台的官方客户端，也不隶属于网易云音乐、腾讯音乐娱乐集团或汽水音乐/抖音。请用户自行遵守对应平台的服务协议、版权规则和会员权益规则。

## 原 Mineradio NOTICE 中的社区贡献

原 Mineradio NOTICE 列出的 Cuefield AutoMix、Wallpaper Engine 本地曲库、首页信息架构、汽水音乐二维码登录等社区贡献内容：汽水音乐二维码登录（原版 `qishui-auth-v6` / `qishui-qr-login` / `qishui-auth-v6/` 资源与 `qishui-api.js`）按用户要求保留并适配到插件宿主；其余未迁移。
