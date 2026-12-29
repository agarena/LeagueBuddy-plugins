# LeagueBuddy 插件公开仓库

本仓库公开 LeagueBuddy 宿主三个插件的源代码、发布包（GitHub Release）与插件更新源元数据（`updates/*.json`）。

- 本仓库不是 LeagueBuddy 宿主本体仓库，仅包含插件。
- 每个插件保留各自的许可证，仓库根目录不设覆盖子目录的 LICENSE。

## 插件列表

| 插件 ID | 名称 | 版本 | 许可证 | 源码目录 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `aram-quiz` | 英雄问答 | 1.2.0 | MIT | [`plugins/aram-quiz/`](plugins/aram-quiz/) | 房间底部小卡片：海克斯知识问答与出装知识问答，数据来自 OP.GG 海斗数据 |
| `mineradio-music` | 音乐播放器 | 2.0.14 | GPL-3.0-only | [`plugins/mineradio-music/`](plugins/mineradio-music/) | 背景视觉预设与歌词、本地 MV 播放、房间音乐小卡与完整音乐面板，支持网易云音乐、QQ 音乐、汽水音乐、本地歌单、播放缓存与下载 |
| `game-recorder-lite` | 游戏录制 | 1.2.1 | GPL-3.0-only | [`plugins/game-recorder-lite/`](plugins/game-recorder-lite/) | 后台 90 秒环形缓冲录屏与系统声音采集，五杀/阵亡/抢龙自动切片，自带 FFmpeg 与录音器 |

## 安装方法

### 方式一：从 ZIP 安装（推荐首次安装）

1. 打开 [Releases](https://github.com/agarena/LeagueBuddy-plugins/releases) 页面，下载需要的插件压缩包：
   - `LeagueBuddy-plugin-aram-quiz-1.2.0.zip`
   - `LeagueBuddy-plugin-mineradio-music-2.0.14.zip`
   - `LeagueBuddy-plugin-game-recorder-lite-1.2.1.zip`
2. 打开 LeagueBuddy 宿主，进入 **设置 → 插件 → 从 ZIP 安装**，选择下载的 zip 压缩包。
3. 插件压缩包根目录为对应插件 ID 文件夹（内含 `plugin.json`），宿主安装器可直接识别。

### 方式二：插件更新（已安装用户）

三个插件的 `plugin.json` 均带有 `updateUrl`，指向本仓库 `main` 分支的更新元数据：

- `https://raw.githubusercontent.com/agarena/LeagueBuddy-plugins/main/updates/aram-quiz.json`
- `https://raw.githubusercontent.com/agarena/LeagueBuddy-plugins/main/updates/mineradio-music.json`
- `https://raw.githubusercontent.com/agarena/LeagueBuddy-plugins/main/updates/game-recorder-lite.json`

在 LeagueBuddy 宿主 **设置 → 插件** 中对已安装插件点击“检查更新”，宿主会读取上述 JSON，下载对应 Release zip 并校验 SHA-256 后安装。装好后建议在插件列表里关闭再开启一次插件（或重启 LeagueBuddy），让后台进程加载新版本。

## 更新源 JSON 说明

`updates/<插件ID>.json` 为静态元数据，字段与 LeagueBuddy 插件更新机制一致：

```json
{
  "version": "1.2.0",
  "zipUrl": "https://github.com/agarena/LeagueBuddy-plugins/releases/download/v2026.12.29/LeagueBuddy-plugin-aram-quiz-1.2.0.zip",
  "sha256": "<zip 的 SHA-256，64 位小写十六进制>",
  "notes": "更新说明",
  "minAppVersion": "1.3.0"
}
```

- `version`：目标版本号，必须与安装包内 `plugin.json` 的 `version` 一致，且高于当前安装版本才会更新。
- `zipUrl`：安装包下载地址（https）。
- `sha256`：安装包 SHA-256，宿主下载后校验，不匹配会取消更新。
- `notes`：简短更新说明。
- `minAppVersion`：要求的最低宿主版本，与插件清单一致。

## Release 下载说明

当前版本发布在 [v2026.12.29](https://github.com/agarena/LeagueBuddy-plugins/releases/tag/v2026.12.29)：

| 资产文件 | 说明 |
| --- | --- |
| `LeagueBuddy-plugin-aram-quiz-1.2.0.zip` | 英雄问答 1.2.0 完整安装包 |
| `LeagueBuddy-plugin-mineradio-music-2.0.14.zip` | 音乐播放器 2.0.14 完整安装包（含运行时 `node_modules`） |
| `LeagueBuddy-plugin-game-recorder-lite-1.2.1.zip` | 游戏录制 1.2.1 完整安装包（含运行时 `bin/ffmpeg.exe` 与 `bin/audiocap.exe`） |

说明：

- 受 GitHub 单文件 100MB 限制，`game-recorder-lite` 的 `bin/ffmpeg.exe`（约 167MB）不提交到 git 仓库，只在 Release 安装包中提供；其来源、精确版本与对应源码声明见 [`plugins/game-recorder-lite/bin/ffmpeg-SOURCE.txt`](plugins/game-recorder-lite/bin/ffmpeg-SOURCE.txt)。
- `mineradio-music` 的运行时依赖 `node_modules/` 不提交到 git 仓库，只在 Release 安装包中提供；依赖清单与许可证说明见 [`plugins/mineradio-music/NOTICE.md`](plugins/mineradio-music/NOTICE.md)。
- 仓库中的插件源码不包含运行数据、缓存、登录 Cookie、个人样片或测试私钥等本地内容。

## 目录结构

```
.
├── plugins/
│   ├── aram-quiz/            # 英雄问答（MIT）
│   ├── mineradio-music/      # 音乐播放器（GPL-3.0-only）
│   └── game-recorder-lite/   # 游戏录制（GPL-3.0-only）
├── updates/
│   ├── aram-quiz.json
│   ├── mineradio-music.json
│   └── game-recorder-lite.json
├── .gitignore
└── README.md
```

## 许可证与第三方声明

- **aram-quiz**：MIT License，全文见 [`plugins/aram-quiz/LICENSE`](plugins/aram-quiz/LICENSE)。
- **mineradio-music**：GPL-3.0-only，全文见 [`plugins/mineradio-music/LICENSE`](plugins/mineradio-music/LICENSE)；上游来源与修改说明见 [`plugins/mineradio-music/NOTICE.md`](plugins/mineradio-music/NOTICE.md)。第三方组件包括：
  - Mineradio（GPL-3.0-only，作者 XxHuberrr）— https://github.com/XxHuberrr/Mineradio
  - Listen 1（MIT，Copyright (c) 2016 Listen 1）— https://github.com/listen1/listen1_chrome_extension ，许可证副本见 `plugins/mineradio-music/ui/app/LICENSE`
  - NeteaseCloudMusicApi 4.32.0（MIT，作者 binaryify）及其随包运行时依赖（axios、crypto-js、express、node-forge、qrcode、pac-proxy-agent 等，各包许可证见对应 `package.json`）
  - 第三方音乐服务声明见 `NOTICE.md`（本插件非任何音乐平台官方客户端）
- **game-recorder-lite**：GPL-3.0-only，全文见 [`plugins/game-recorder-lite/LICENSE`](plugins/game-recorder-lite/LICENSE)；第三方声明见 [`plugins/game-recorder-lite/licenses/NOTICE.txt`](plugins/game-recorder-lite/licenses/NOTICE.txt)。随 Release 安装包附带的组件包括：
  - FFmpeg（GPL-3.0，`win64-gpl` 构建，静态链接 libx264 GPL-2.0-or-later），许可证全文见 [`plugins/game-recorder-lite/bin/LICENSE.txt`](plugins/game-recorder-lite/bin/LICENSE.txt)，精确版本、构建来源与对应源码下载地址见 [`plugins/game-recorder-lite/bin/ffmpeg-SOURCE.txt`](plugins/game-recorder-lite/bin/ffmpeg-SOURCE.txt)
  - 自研录音器 `audiocap.exe` 的完整对应源码见 [`plugins/game-recorder-lite/tools/audiocap/AudioCap.cs`](plugins/game-recorder-lite/tools/audiocap/AudioCap.cs)
  - FFmpeg 内其他静态编译组件（nv-codec-headers、AMF 头文件、libvpl/oneVPL、libdav1d、libopenh264、winpthreads/mingw-w64 等）的许可证与来源见 `licenses/NOTICE.txt` 与 `bin/ffmpeg-SOURCE.txt`
- 各插件的详细说明（如游戏录制的使用说明）与上游声明见对应插件目录内的 `README.md` / `NOTICE.md`。
