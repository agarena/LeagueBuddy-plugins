# 音乐播放器插件（`lb-music`）

LeagueBuddy 音乐插件：把原版 **Mineradio** 精简后整体植入插件，保留 **网易云音乐 / QQ 音乐 / 汽水音乐** 三个平台，提供三个界面入口（全窗口背景视觉、房间底部小部件、完整播放器面板）。

- 插件 id：`lb-music`
- 许可证：`GPL-3.0-only`（衍生自 Mineradio，见 `NOTICE.md` 与 `LICENSE`）
- 前端底座：**Listen 1**（MIT，源码二次开发于 `ui/app/`，原许可证见 `ui/app/LICENSE`）
- 权限：`storage`、`network`、`auth-window`、`events:in-game`
- 上游来源：Mineradio（https://github.com/XxHuberrr/Mineradio）；Listen 1：https://github.com/listen1/listen1_chrome_extension

## GitHub 更新与发布

- GitHub 源码目录：https://github.com/agarena/LeagueBuddy-plugins/tree/main/plugins/lb-music
- 更新源（`updateUrl`）：https://raw.githubusercontent.com/agarena/LeagueBuddy-plugins/main/updates/lb-music.json
- 当前版本：`2.1.10`
- 发布包：`LeagueBuddy-plugin-lb-music-2.1.10.zip`（zip 根目录 `lb-music/`，上传到 GitHub Release 资产，不进 git 仓库）
- 发布规则：每次升级必须先递增 `plugin.json` 的 `version`（semver，例如 `2.0.11` → `2.0.12`），随后自动发布到 GitHub：打包干净 zip（排除 `data/`、`cache/`、`.workbuddy/`、`scripts/`、`tests/`、`fixtures/`、临时/个人文件与凭证；保留 `LICENSE`、`NOTICE.md`、`assets/`、`main.cjs`、`plugin.json`、`server/`、`ui/` 及运行时 `node_modules/`）→ 上传 GitHub Release 资产 → 计算 SHA-256 并更新仓库 `updates/lb-music.json`（`version`/`zipUrl`/`sha256`/`notes`/`minAppVersion`）→ commit/push → 验证 raw JSON 与 zip 下载 sha256 一致；不得只改本地不发布。
- 说明：运行时依赖 `node_modules/` 只进 Release 安装包 zip，不提交到 git 仓库（见仓库 `.gitignore` 与 `NOTICE.md`）。

### 前端入口（Listen 1 底座）

- `ui/app/listen1.html`：widget / panel 共用入口，按 URL `?surface=widget|panel` 与宿主 `init.surface` 区分。
- `ui/app/lb-bridge.js`：宿主 SDK / 主题 / localStorage shim（`/api/lb/storage`）/ `window.LB.api`。
- `ui/app/lb-sync.js`：widget / panel 与 `/api/player/*` 双向同步（claim / heartbeat / release / update）。
- `ui/app/lb-theme.css`：深色主题、强调色 `#4fe3c1` 与 320×72 / 720×496（宿主大窗口 1.25 倍缩放下视觉 900×620）布局适配。
- `ui/app/js/provider/{netease,qq,qishui}.js`：三平台 provider 改为调用本插件后端 `/api/*`；封面与音频经 `/api/cover`、`/api/audio` 本地代理。
- 旧 `ui/widget.html`、`ui/panel.html`、`ui/background.html` 等保留（背景入口继续使用 `ui/lb/shim.js`、`ui/lb/surface-sync.js`），后续清理。

### 对局事件音乐与 BGM 设置页（2.1.8 / 2.1.9 / 2.1.10）

- 规则包页面：`contributes.rulePackages` 声明 `{ id: 'bgm', title: 'BGM', entry: 'ui/rules/index.html' }`，在宿主「发送页 → BGM」页签中以沙箱 iframe 加载；页面文件为 `ui/rules/index.html`、`rules.js`、`rules.css`。页面只有两块：
  - **事件音乐**：五杀播放（宿主规则 `lb-music:multikill-play`）与阵亡播放（`lb-music:death-play`），各有开关、BGM 文件下拉（只列 BGM 目录扫描结果）和音量 0-100；能力统一为 `music-play`，参数 `volume`、`bgmFile`。
  - **进入BP后暂停音乐**：独立开关，属于插件自己的设置而非宿主规则；开启后进入 BP/对局暂停普通音乐，对局结束恢复。
- 固定行为：五杀播一遍（播完自动停并恢复原音乐）；阵亡循环播放（复活、对局结束或复活倒计时兜底定时器触发时自动停并恢复）；复活恢复不再单独成规则。
- BGM 文件：扫描 `data/local-music/BGM/`（用户，优先）与 `bundled/local-music/BGM/`（内置），同名以用户目录为准；选择只允许扫描结果里的文件，选不到或被删时兜底按五杀/阵亡默认匹配。
- 2.1.10：BGM 下拉只显示片段名，去掉开头的 `五杀-`/`阵亡-` 前缀与文件扩展名（如 `五杀-RISE高潮.mp3` 显示为 `RISE高潮`），保存的 `bgmFile` 仍是真实文件名。
- 清单变化：权限新增 `events:in-game`；`contributes.background.keepAliveInGame: true`；`capabilities` 只保留 `music-play`（参数 `volume`、`bgmFile`）；`defaultRules` 只保留 `multikill-play`（五杀播放）与 `death-play`（阵亡播放）；旧的 5 条规则（复活恢复、进入BP暂停、Alt+Q 快捷键切换）已删除。
- 设置与导入导出：插件设置存 `data/storage.json` 的 `lb-event-music:settings`（`{ pauseInGame: boolean }`，默认 `true`）；`rulePackage.exportConfig` / `rulePackage.importConfig` 配置新增 `eventMusic: { pauseInGame }`。
- 后端接口：IPC 新增 `eventMusic.getSettings`、`eventMusic.setSettings`、`eventMusic.getBgm`；HTTP 新增 `GET /api/event-music/policy`；`/api/event-bgm/audio` 支持 `file` 参数；启动后调用宿主 `events.rules.list` 将旧规则参数清理为 `{ volume, bgmFile }`。
- 播放器面板：`ui/app/listen1.html` 与 `ui/app/js/controller/lb_panel.js` 删除旧的「对局事件」页和底部「对局事件」按钮，只保留歌单/播放/登录/背景设置。
- 背景页修复：`ui/light/background.js` 进入 BP/对局接管普通音乐时，在线曲目改为按平台接口解析地址再走 `/api/audio` 代理（修复原来缓存 key 拼错导致 404 没声音）；背景页启动和进入 BP/对局时主动拉取 `/api/event-music/policy`。

---

## 1. 目录结构

```
plugins/lb-music/
  plugin.json                 清单（background / slots / panels / rulePackages / capabilities / defaultRules）
  main.cjs                    插件后端入口（Node 子进程 + IPC 协议）
  server/
    app.cjs                   本地 HTTP 服务（127.0.0.1 随机端口，token + CORS）、
                              /api/lb/* 桥接、登录流程、三入口播放状态镜像、旧图片缓存代理
    mineradio-core.cjs        原版 server.js 裁剪后的业务核心（网易云/QQ/汽水全部原版逻辑）
    lb-bridge.cjs             /api/lb/storage、旧数据迁移、歌词缓存、FX 自动保存
    config.cjs                路径配置（只写宿主注入的 data/ 与 cache/）
    qishui-api.js             原版汽水音乐接口（原样保留）
    qishui-auth-v6.js         原版汽水登录运行时（随包保留；宿主 auth-window 实现了等价运行时）
    qishui-qr-login.js        原版汽水扫码登录状态机（仅把 Electron 运行时改为宿主桥接）
    qishui-host-auth.cjs      汽水登录宿主桥接适配器（auth.openWindow mode=qishui）
    qishui-auth-v6/           汽水安全组件资源（security_seed/host、react、bdms.js 等，宿主加载）
    qishui-audio-decryptor/   汽水加密音频解密（原样保留）
    qq-vip-api.js             原版 QQ 会员判定（原样保留）
    util.cjs                  Cookie / HTTP / 原子写盘 / 代理白名单工具
  ui/
    background.html / widget.html / panel.html   三个入口
    js/ css/ assets/ vendor/ ...                 原版 Mineradio 前端资源
    lb/shim.js               宿主适配薄层（fetch/存储/desktopWindow shim）
    lb/surface-sync.js       三入口播放状态同步（/api/player/*）
    lb/trim.js / theme.css   已裁减功能隐藏与主题
    rules/                   自定义 BGM 规则包页面（index.html / rules.js / rules.css）
  assets/icon.png            插件图标
  node_modules/              NeteaseCloudMusicApi 4.32.0 依赖闭包（含 qrcode；已打临时目录补丁）
  scripts/test-backend.cjs   独立后端自测（不依赖宿主）
  scripts/test-event-music.cjs  对局事件音乐与 BGM 规则包自测（不依赖宿主）
  LICENSE / NOTICE.md / README.md
```

运行时只写 `<dataDir>`（宿主注入 `LB_PLUGIN_DATA_DIR`，缺省 `plugins/lb-music/data`）与
`<cacheDir>`（`LB_PLUGIN_CACHE_DIR`，缺省 `cache`）。不写插件代码目录、`%APPDATA%`、`D:\MineradioCache` 或系统临时目录。

### 数据文件

| 文件 | 说明 |
| --- | --- |
| `data/cookies/netease.cookie` | 网易云 Cookie 头（兼容旧插件） |
| `data/cookies/qq.cookie` | QQ 音乐 Cookie 头（兼容旧插件） |
| `data/cookies/qishui.cookie` | 汽水音乐 Cookie 头 |
| `data/qishui-token.json` | 汽水开放平台 token（`QISHUI_TOKEN_FILE` 指向这里） |
| `data/qishui-qr-login.json` | 汽水扫码登录配置（设备标识、Cookie、msToken） |
| `data/settings.json` | 旧版设置/队列/当前曲目（继续读写兼容） |
| `data/visual.json` | 旧版视觉预设（继续读写兼容） |
| `data/recent.json` | 旧版最近播放（继续读写兼容） |
| `data/storage.json` | 新前端 localStorage 键值存储 |
| `data/storage.json` 的 `lb-event-music:settings` | 对局内普通音乐策略 `{ pauseInGame: boolean }`（默认 `true`：进入 BP/对局暂停普通音乐） |
| `data/current-fx-autosave.json` | 原版 FX 自动保存文件（磁盘镜像） |
| `cache/lyrics/` | 服务端歌词缓存（旧 `<provider>-<id>.json` 保留；新前端歌词缓存 `<sha256>.json`） |
| `cache/images/` | 旧版图片缓存（`/api/image` 继续复用） |
| `cache/netease-tmp/` | NeteaseCloudMusicApi 匿名 token 目录 |

---

## 2. 宿主协议（`main.cjs`）

- 环境变量：`LB_PLUGIN_ID / LB_PLUGIN_DIR / LB_PLUGIN_DATA_DIR / LB_PLUGIN_CACHE_DIR / LB_PLUGIN_API_VERSION`。
- 协议：宿主 → 插件 `request / event / host-response`；插件 → 宿主 `ready / response / host-request / ui-event`。
- `backend.call('server.info')` 返回 `{ port, token, baseUrl, pluginId, apiVersion }`。
- 本地 HTTP 仅监听 `127.0.0.1` 随机端口；所有 `/api/*` 必须带 token：
  - 推荐请求头 `X-LB-Token: <token>`；
  - 也接受查询参数 `?token=<token>`（`<audio src>`、`<img src>` 等无法加头的场景）；
  - `/api/qishui/login/check?token=<二维码token>` 的 `token` 是二维码 token，与鉴权 token 同名：前端应使用 `X-LB-Token` 头，后端会检查请求头或任一 `token` 查询参数是否匹配。
- CORS：`Access-Control-Allow-Origin: *`，允许 `content-type, x-lb-token, range` 与 `OPTIONS` 预检。
- 事件（`ui-event` → `lbPlugin.on('backend.event', ...)`）：
  - `auth.login`：`{ provider, ok, info, cookie? }` 或 `{ provider, ok:false, error:{message,code} }`
  - `auth.changed`：`{ provider, info }`
  - `player.state`：播放器状态快照；`player.owner`：`{ owner, updatedAt }`
  - `cache.cleared`：`{ at }`
- `main.cjs` 兼容方法：`server.info`、`ping`、`auth.status`、`auth.loginState`、`qq.login`、`netease.loginWindow`、`netease.logout`、`qq.logout`、`qishui.logout`、`cache.clear`、`deactivate`。

### 登录窗口（宿主 `auth.openWindow`）

| 平台 | 参数 | 说明 |
| --- | --- | --- |
| 网易云 | `{ id:'netease', mode:'netease', url:'https://music.163.com/#/login', cookieNames:['MUSIC_U'], timeoutMs:180000 }` | 复用宿主已有模式 |
| QQ 音乐 | `{ id:'qq', mode:'qqmusic', url:'https://y.qq.com/n/ryqq/profile', cookieNames:['uin','qm_keyst'], timeoutMs:180000 }` | 复用宿主已有模式（含预热播放票据） |
| 汽水音乐 | `{ id:'qishui', mode:'qishui', action:'create'|'check'|'clear', assetsDir, identity, token? }` | **宿主最小扩展**：`electron/plugins/auth-window.js` 的 `qishui` 模式，托管隐藏 BrowserWindow + 隔离分区 `persist:plugin-lb-music-qishui`，运行原版 bdms 签名流程；`create` 返回 `{token, qrcodeIndexUrl, scanUrl, expireTime, msToken}`，`check` 返回 `{envelope, confirmed, cookie, msToken}`，`clear` 清理会话。资源目录由插件传入 `server/qishui-auth-v6`。 |

---

## 3. 插件桥接接口（`/api/lb/*` 等）

### 3.1 存储桥

- `GET /api/lb/storage` → `{ data: { key: value, ... } }`
  - 读取 `data/storage.json`，并在缺少对应键时从旧文件迁移（不修改旧文件）：
    - `settings.json.volume` → `apex-player-volume`（字符串）
    - `settings.json.track/queue/queueIndex/durationMs` → `mineradio-last-playback-v1`（原版 `{version:1,savedAt,reason,currentIdx,currentTime,duration,playing,current,queue}` JSON 字符串）
    - `visual.json.preset/params/updatedAt` → `mineradio-current-fx-autosave-v1`（原版 FX autosave JSON 字符串）
      - 预设 id→原版索引：`starry→5`、`emily→0`、`tunnel→1`、`planet→2`、`void→3`、`vinyl→4`、`galaxy→5`、`skull→6`、`sonic→7`、`eclipse→9`、`drizzle→10`、`flock→11`、`bloom→12`
      - `params.intensity→intensity`、`params.speed→speed`、`params.opacity→backgroundOpacity`
    - `recent.json` → `mineradio-listen-stats-v1`（原版听歌统计 `{history,songs,artists,updatedAt}` JSON 字符串，首页「接着听/最近播放」可见）
  - 若 `data/current-fx-autosave.json` 存在则优先于 `visual.json`。
- `POST /api/lb/storage` 支持：
  - `{ key, value }`（单键；`value: null` 表示删除该键）
  - `{ items: [{ key, value }, ...] }` 或 `{ entries: [...] }`
  - `{ data: { key: value, ... } }` 或 `{ values: {...} }`
  - 写入 `data/storage.json`，并镜像回旧文件（保留其他字段）：
    - `apex-player-volume` → `settings.json.volume`
    - `mineradio-last-playback-v1` → `settings.json.track/queue/queueIndex/durationMs`
    - `mineradio-current-fx-autosave-v1` → `visual.json` + `data/current-fx-autosave.json`
    - `mineradio-listen-stats-v1` → `recent.json`（按 history 前 50 合并去重）
  - 返回 `{ ok:true, saved, keys }`。

### 3.2 登录桥

- `POST /api/lb/auth/open` `{ provider: 'netease' | 'qq' | 'qishui', async?: boolean }`
  - 网易云/QQ：默认等待登录窗口完成，成功返回 `{ started:true, pending:false, ok:true, provider, cookie, info }`（`cookie` 可直接再 POST 给 `/api/login/cookie` 或 `/api/qq/login/cookie`，幂等）；`async:true` 时最多等 8 秒，未完成返回 `{ started:true, pending:true, provider, startedAt }`，后台继续并广播 `auth.login`/`auth.changed`。失败返回 HTTP 400 `{ ok:false, provider, error, code, message, partial }`。
  - 汽水：返回二维码 `{ ok:true, provider:'qishui', mode:'qr', token, qrcode(dataURL), qrcodeIndexUrl, expireTime, message }`，之后轮询 `/api/qishui/login/check?token=<token>`（原版路径）。
- `POST /api/lb/auth/clear` `{ provider }`：清空对应 Cookie 文件，并调用宿主 `auth.clear` 清理隔离分区；广播 `auth.changed`。
- `GET /api/auth/status`：`{ netease, qq, qishui }` 登录态。
- `GET /api/auth/login/state`：`{ netease, qq, qishui }` 登录流程状态（完成后含 `cookie` 与 `info`）。

### 3.3 桌面能力薄接口（对应原版 `window.desktopWindow.*`）

| 原版调用 | 后端接口 |
| --- | --- |
| `readLyricCache(key)` | `GET /api/lb/lyric-cache?key=...` → `{ ok, hit, payload?, cachedAt?, error? }` |
| `writeLyricCache(key, payload)` | `POST /api/lb/lyric-cache` `{ key, payload }` → `{ ok }`（写 `cache/lyrics/<sha256(key)>.json`） |
| `readCurrentFxAutosaveSync()` | `GET /api/lb/fx-autosave` → `{ ok, payload }` |
| `saveCurrentFxAutosave(payload)` | `POST /api/lb/fx-autosave` `{ ...payload }` → `{ ok }`（写 `data/current-fx-autosave.json`，并同步 storage 键与 `visual.json`） |
| `openNeteaseMusicLogin()` / `openQQMusicLogin()` | `POST /api/lb/auth/open` `{ provider }` |
| `clearNeteaseMusicLogin()` / `clearQQMusicLogin()` / `clearQishuiMusicLogin()` | `POST /api/lb/auth/clear` `{ provider }` |
| 本地曲库/内置歌单/壁纸/桌面歌词/内存/更新等 | 已删除，前端 shim 返回空结果 |

### 3.4 三入口播放状态镜像（前端 `ui/lb/surface-sync.js`）

- `GET /api/player/state` → 当前状态快照
- `POST /api/player/claim` `{ owner:'widget'|'panel', clientId }` → `{ owner, state }`
- `POST /api/player/heartbeat` `{ owner, clientId }` → `{ owner, state }`
- `POST /api/player/release` `{ owner, clientId }` → `{ owner }`
- `POST /api/player/update` `{ owner, clientId, patch }` → `{ ok, state }`（非控制方 409）
- 广播 `player.state` / `player.owner`。状态仅内存保存，持久化由前端 `mineradio-last-playback-v1` 存储键负责。

### 3.5 房间底部小卡（`ui/widget.html`）

- 清单 `contributes.slots` 的 `room.profile.overview` 声明 `width: 320`、`height: 72`：宿主按该尺寸布局与缩放（设置 → 插件 → 布局调整预览同步显示横向小卡），不填满插件区高度。
- 布局为紧凑横向播放条：上行「44px 封面 + 歌名/歌手 + 播放顺序/上一首/播放暂停/下一首/队列」，底部为 4px 细进度条；外框无边框、无圆角、无阴影。`html` / `body` / `#desktop-window-shell` 主背景为固定实色 `#1e222a`（与主程序房间面板 `--rdp-panel` 一致），不依赖宿主底色；封面与按钮保留自身样式。小卡内隐藏原版音质按钮、来源徽章与 toast 浮层，不新增额外按钮。
- 点击封面或歌名仍由 `trim.js` 的捕获监听打开完整播放面板。
- 小卡控制按钮（`togglePlay` / `prevTrack` / `nextTrack` / `cyclePlayMode`）由 `trim.js` 包装：小卡已是控制方（`LB.isWidgetOwner()`）时同步直接执行，否则先调用 `surface-sync.js` 暴露的 `LB.claimWidgetControl()` 认领音频控制权（若完整面板已关闭但未释放控制权，会先释放 panel 再重新 claim）；执行后调用 `LB.flushPlayerState()` 立即镜像状态；进度条 `pointerdown` 同样先认领控制权。完整面板关闭后小卡通过 `player.owner` 事件恢复播放。
- `lb/shim.js` 的 DOM 占位节点 `removeChild` 必须真实移除子节点（不能 no-op）：原版 `clearWorkflowSvg` 使用 `while (el.firstChild) el.removeChild(el.firstChild)`，占位节点 no-op 会在登录态存在时让 widget/background 主线程死循环，导致小卡所有按钮点不动。

### 3.6 图片与旧缓存

- `/api/cover`：原版行为（原 URL 代理，`Cache-Control: public, max-age=86400`）。
- `/api/image?url=...`：旧插件图片缓存兼容接口，复用 `cache/images/<sha1>.(jpg|png|webp|gif)` + `.json`。

---

## 4. 业务路由

### 保留（原路径与原行为，参数/音质/兜底/缓存策略未改）

- 网易云：`/api/search`、`/api/discover/home`、`/api/song/url`、`/api/lyric`、`/api/cover`、`/api/audio`、`/api/playlist/*`（`tracks`、`subscribe`、`create`、`add-song`）、`/api/user/playlists`、`/api/album/*`（`detail`、`subscribe`、`subscribe/check`）、`/api/artist/detail`、`/api/song/like/check`、`/api/song/like`、`/api/song/comments`、`/api/song/comments/like`、`/api/login/*`（`cookie`、`qr/key`、`qr/create`、`qr/check`、`status`）、`/api/logout`
- QQ 音乐：`/api/qq/search`、`/api/qq/song/url`、`/api/qq/lyric`、`/api/qq/user/playlists`、`/api/qq/playlist/tracks`、`/api/qq/artist/detail`、`/api/qq/album/detail`、`/api/qq/song/comments`、`/api/qq/login/status`、`/api/qq/login/cookie`、`/api/qq/logout`、`/api/qq/login/window`
- 汽水音乐：`/api/qishui/login/qrcode`、`/api/qishui/login/check`、`/api/qishui/status`、`/api/qishui/login/status`、`/api/qishui/logout`、`/api/qishui/search`、`/api/qishui/feed`、`/api/qishui/user/playlists`、`/api/qishui/playlist/tracks`、`/api/qishui/song/like/check`、`/api/qishui/song/like`、`/api/qishui/playlist/collect`、`/api/qishui/playlist/add-song`、`/api/qishui/album/collect`、`/api/qishui/song/comments`、`/api/qishui/song/url`、`/api/qishui/lyric`
- 其他：`/api/platform/capabilities`（仅三平台）、`/api/app/version`、`/api/health`、`/api/auth/status`、`/api/auth/login/state`

### 已删除

酷狗、Spotify、播客/DJ 分析、Cuefield AutoMix、本地曲库、内置歌单、更新检查、天气电台、壁纸引擎、桌面歌词、托盘、全局快捷键、系统内存、登录彩蛋门、听歌报告/同步日志、音乐节拍磁盘缓存、静态文件服务等。

---

## 5. 前端 shim 约定

- 原版前端相对路径 `/api/*` 由 `ui/lb/shim.js` 改写到 `http://127.0.0.1:{port}` 并加 `X-LB-Token`；媒体/图片 URL 追加 `?token=`。
- `localStorage` 由 shim 内存映射到 `/api/lb/storage`（启动预加载、变更批量/逐键写回）。
- `window.desktopWindow` 由 shim 提供：登录/清除走 `/api/lb/auth/open|clear`，歌词缓存与 FX 自动保存走存储键/桥接接口，其余已裁减能力返回空结果。
- 登录事件 `auth.login` / `auth.changed` 到达时刷新三平台登录态。

---

## 6. 自测

```bash
cd plugins/lb-music
node --check main.cjs
node --check server/app.cjs && node --check server/mineradio-core.cjs && node --check server/lb-bridge.cjs
node scripts/test-backend.cjs
node scripts/test-event-music.cjs
```

`scripts/test-backend.cjs` 使用临时 data/cache 目录与模拟宿主 `auth.openWindow`（含汽水 `qishui` 模式），覆盖旧数据迁移、存储写回、FX/歌词缓存、登录事件、播放状态镜像与已删除路由 404。`scripts/test-event-music.cjs` 同样使用临时 data/cache 目录与模拟宿主，覆盖 `eventMusic.*` IPC、`/api/event-music/policy`、`/api/event-bgm/audio?file=`、五杀/阵亡 BGM 行为与兜底定时器、旧规则参数清理、BGM 目录扫描与规则包配置导入导出。真实扫码/登录窗口流程仍需在宿主应用中验证。
