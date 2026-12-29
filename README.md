# 英雄问答（aram-quiz）

LeagueBuddy 独立插件：把**海克斯知识问答**与**出装知识问答**合并为同一个插件，在房间底部插件区挂载两张**小卡片**（与音乐播放器控制台同尺寸、可拖拽），各自拥有独立的「英雄数据」面板；后续可继续在同一个插件里扩展其他问答类型。

- **海克斯知识问答（slot id: `augment`）**：给出一个英雄，从 4 个同稀有度（白银 / 黄金 / 棱彩）且都是该英雄常用的海克斯强化中，选出在 OP.GG 海斗数据里最适合它的一个；每套随机抽 10 题且一套内不重复英雄，作答后显示对错与各选项统计（选用率 / 强度分 / 评级），答对约 1 秒后自动进入下一道，答错需手动点击「下一题」或按 Enter / Space 继续，第 10 题后展示本套总结。
- **出装知识问答（slot id: `item`）**：给出一个英雄，从 4 件该英雄常用成装中选出胜率最高、领先最明显的一件；同样每套 10 题、一套内不重复英雄、作答后显示各选项胜率 / 选用率，答对自动切题、答错手动继续与本套总结。
- 两张卡片作答前选项行只保留图标 + 名称，作答后才追加一行紧凑统计小字（正确项标「推荐」、答错所选项标「已选」）；选中 / 正确 / 错误用低调的边框与底色区分；累计统计（`total / correct / streak / bestStreak`）跨套继续累计。

- 插件 id：`aram-quiz`（与文件夹名一致）· 版本 `1.3.0` · `apiVersion: 1` · `minAppVersion: 1.3.0` · 许可证 MIT
- 权限：`network`（后端请求 OP.GG 公共接口并代理图片）、`storage`（海克斯答题统计写在 `<data>/quiz-stats.json`；不调用宿主 storage API）
- 不修改主程序；所有运行时数据只写宿主注入的 `<data>/` 与 `<cache>/`，不写插件代码目录或插件目录之外。

## GitHub 更新与发布

- GitHub 源码目录：https://github.com/agarena/LeagueBuddy-plugins/tree/main/plugins/aram-quiz
- 更新源（`updateUrl`）：https://raw.githubusercontent.com/agarena/LeagueBuddy-plugins/main/updates/aram-quiz.json
- 当前版本：`1.3.0`
- 发布包：`LeagueBuddy-plugin-aram-quiz-1.3.0.zip`（zip 根目录 `aram-quiz/`，上传到 GitHub Release 资产，不进 git 仓库）
- 发布规则：每次升级必须先递增 `plugin.json` 的 `version`（semver，例如 `1.3.0` → `1.3.1`），随后自动发布到 GitHub：打包干净 zip（排除 `data/`、`cache/`、`.workbuddy/`、`scripts/`、`tests/`、`fixtures/`、临时/个人文件与凭证；保留 `LICENSE`、`README.md`、`assets/`、`main.cjs`、`plugin.json`、`server/`、`ui/`）→ 上传 GitHub Release 资产 → 计算 SHA-256 并更新仓库 `updates/aram-quiz.json`（`version`/`zipUrl`/`sha256`/`notes`/`minAppVersion`）→ commit/push → 验证 raw JSON 与 zip 下载 sha256 一致；不得只改本地不发布。

## 目录结构

```
plugins/aram-quiz/
  plugin.json                    # 清单：两个房间插槽 + 两个英雄数据面板
  main.cjs                       # 插件后端入口（独立子进程，Node IPC + 统一本地 HTTP 服务）
  server/
    util.cjs                     # 共享工具：HTTP 超时、原子写、HTML 清洗、图标 URL 白名单、洗牌
    http-util.cjs                # 共享 HTTP 工具：CORS、JSON/错误响应、读请求体、token 校验
    augment-opgg.cjs             # 海克斯 OP.GG 客户端：强化元数据 / 单英雄强化 / 榜单 / 原始胜率 + 缓存
    augment-quiz.cjs             # 海克斯出题规则、解析文案、答题统计纯逻辑（可单测）
    augment-service.cjs          # 海克斯服务逻辑：出题、预取队列、判分、统计、英雄数据、图标代理
    item-opgg.cjs                # 出装 OP.GG 客户端：装备 / 英雄元数据、大乱斗装备统计 + 缓存
    item-quiz.cjs                # 出装纯逻辑：装备过滤、候选构建、组题、题目校验（可单测）
    item-service.cjs             # 出装服务逻辑：组题调度、预取队列、英雄数据、本地图片缓存兼容接口
    app.cjs                      # 统一 HTTP 服务：单端口 + 单 token，按 mode=augment|item 路由
  ui/
    augment.html                 # 海克斯卡片（body data-mode="augment"）
    item.html                    # 出装卡片（body data-mode="item"）
    panel.css                    # 两张卡片共享样式（按 data-mode 切换强调色，外观保持原样）
    panel.js                     # 卡片共享逻辑（按模式调用对应后端接口与英雄数据面板）
    hero-data-augment.html       # 海克斯英雄数据面板（body data-mode="augment"）
    hero-data-item.html          # 出装英雄数据面板（body data-mode="item"）
    hero-data.css                # 英雄数据面板共享样式
    hero-data.js                 # 英雄数据面板共享逻辑（按模式展示强化排行 / 装备排行）
  assets/
    icon.svg                     # 插件图标
    champions.json               # 内置英雄池（海克斯出题用：id、中文名、称号、OP.GG 头像 alias）
    rarity/{silver,gold,prismatic}.png  # 官方稀有度等级图标
  scripts/
    test-backend.cjs             # 海克斯问答离线测试（注入假 OP.GG fetch，不依赖外网）
    test-live.cjs                # 可选：海克斯问答真实联网验证
    live-probe.cjs               # 可选：出装问答真实 OP.GG 接口抽样
  tests/
    fixtures.cjs                 # 出装测试夹具
    item-quiz.test.cjs           # 出装纯逻辑测试
    item-backend.test.cjs        # 出装 HTTP 服务与本地图片缓存接口测试
    augment-backend.test.cjs     # 运行 scripts/test-backend.cjs 的 node:test 包装
    manifest.test.cjs            # 清单校验、接入点与静态资源存在性、前端无外链资源
    ipc-smoke.test.cjs           # 真实 fork main.cjs 的 IPC 冒烟测试
  README.md
  LICENSE
```

## 接入点（contributes）

| 类型 | id | 说明 |
| --- | --- | --- |
| `slots` | `augment` | `room.profile.overview`，标题「海克斯知识问答」，入口 `ui/augment.html`，priority 30 |
| `slots` | `item` | `room.profile.overview`，标题「出装知识问答」，入口 `ui/item.html`，priority 20 |
| `panels` | `hero-data-augment` | 标题「英雄数据」，入口 `ui/hero-data-augment.html`，760×600；由海克斯卡片右上角按钮通过 `lbPlugin.panel.open('hero-data-augment')` 打开 |
| `panels` | `hero-data-item` | 标题「英雄数据」，入口 `ui/hero-data-item.html`，760×600；由出装卡片右上角按钮通过 `lbPlugin.panel.open('hero-data-item')` 打开 |

宿主支持按面板（slot）启用 / 停用；不提供独立动作按钮。卡片外观、文案与交互与合并前保持一致。

## 统一后端

`main.cjs` 启动一个子进程、一个本地 HTTP 服务（只监听 `127.0.0.1` 随机端口）与一个 token，内部同时持有海克斯服务与出装服务：

- 海克斯缓存写 `<cache>/opgg/`、`<cache>/icons/`；统计写 `<data>/quiz-stats.json`（结构 `{ version: 1, total, correct, streak, bestStreak }`，兼容旧海克斯插件数据）。
- 出装缓存写 `<cache>/meta/`、`<cache>/aram/`、`<cache>/images/`；不写 `data/`。
- 两套服务各自维护后台预生成下一题队列（最多 2 道待发题目）、缓存与过期回退；出题接口支持排除列表（`excludeChampionIds` / `exclude`），取预取题时自动跳过被排除英雄，用于保证一套 10 题内不重复同一英雄（全部被排除时回退，避免整套无法继续）；`clearCache` 同时重置两套内存状态、清空 `<cache>/` 并重建 `opgg/`、`icons/`、`images/`，保留 `<data>/quiz-stats.json`。

### 本地 HTTP 接口

所有 `/api/*` 请求必须带 token（`?token=` 或 `X-LB-Token`），未授权返回 `401 UNAUTHORIZED`；处理 `OPTIONS` 预检（`204` + CORS 头）。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | `{ ok: true, pluginId: 'aram-quiz', modes: ['augment', 'item'], time }` |
| POST/GET | `/api/quiz/next?mode=augment` | 海克斯出题（公开字段，不含答案与强度分）；可选 `excludeChampionIds`（POST 请求体数组或查询参数逗号分隔）排除本套已出英雄；失败：`502 OPGG_UNAVAILABLE` / `503 QUIZ_GENERATION_FAILED` |
| POST | `/api/quiz/answer?mode=augment` | 请求体 `{ questionId, optionId }` → 判分 + 解析 + 各选项强度分 + 统计；错误：`400 INVALID_QUESTION/INVALID_OPTION/INVALID_JSON`、`404 QUESTION_EXPIRED`、`500 PERSIST_FAILED` |
| GET | `/api/quiz/stats?mode=augment` | 海克斯答题统计 `{ version, total, correct, streak, bestStreak, accuracy }` |
| GET | `/api/quiz/next?mode=item`（可选 `championId`、`exclude`） | 出装出题 → `{ question, serverTime }`；`exclude` 为逗号分隔的英雄 id 列表（也可用 `excludeChampionIds`）；通用出题走后台预取队列并跳过被排除英雄 |
| GET | `/api/champions?mode=augment` | 海克斯英雄列表 `{ champions: [{ id, name, title, alias, image }] }` |
| GET | `/api/champion/detail?mode=augment&id=` | 海克斯英雄详情：原始大乱斗胜率 + 强化强度排行（按 performance 降序） |
| GET | `/api/champions?mode=item` | 出装英雄列表 `{ champions: [{ id, key, name, title, imageUrl }] }`（仅标准英雄） |
| GET | `/api/champion/detail?mode=item&id=` | 出装英雄详情：原始大乱斗胜率 + 装备胜率排行（`meta.depth/minPlays`） |
| GET | `/api/icon?url=...` | 兼容接口：仅读取本地 `cache/icons`（不联网下载；未缓存返回 404） |
| GET | `/api/image?kind=item\|champion&id=` | 兼容接口：仅读取本地 `cache/images`（不联网下载；未缓存返回 404） |

缺少或无效的 `mode` 返回 `400 INVALID_MODE`。

### 后端 RPC（宿主 IPC）

| 方法 | 说明 |
| --- | --- |
| `server.info` | `{ port, token, baseUrl, pluginId, apiVersion }`（界面据此访问本地 HTTP 服务） |
| `quiz.next` | 兼容旧方法：默认海克斯出题；`params.mode === 'item'` 时返回 `{ question }`；支持 `params.excludeChampionIds` 排除本套已出英雄 |
| `quiz.augment.next` / `quiz.augment.answer` / `quiz.augment.stats` | 海克斯问答（与 HTTP 接口同逻辑） |
| `quiz.answer` / `quiz.stats` | 海克斯问答兼容别名 |
| `quiz.item.next` | 出装出题，返回 `{ question }` |
| `cache.clear` / `onCacheClear` | 清空 `<cache>/` 并重建 `opgg/`、`icons/`、`images/`，保留 `<data>/` |
| `ping` | `{ ok: true, at }` |
| `deactivate` | 返回 `{ ok: true }` 后关闭服务并退出 |

事件：收到宿主 `cache.cleared` / `cache.clear` 事件时同样清空缓存。本插件不调用宿主 API（不请求 `matches.*` / `storage.*`）。

## 海克斯知识问答规则（`server/augment-quiz.cjs`）

1. **英雄池**：海克斯大乱斗榜单前 60 位英雄（按 rank），榜单不可用时用内置 173 位英雄；优先避开最近 10 道题出过的英雄，并支持 `excludeChampionIds` 排除本套已出英雄（全部排除时回退）。
2. **有效强化过滤**：元数据存在且 `rarity ∈ {1,4,8}`；名称非空且不是 `？？？`；`performance > 0`；`tier ∈ {0..4}`（排除无评级 `tier=5`）；`desc/tooltip` 经 `cleanHtml` 清洗；图标必须是白名单 URL。
3. **按稀有度分组**：每个稀有度单独成题，绝不混用；每个稀有度先按 `popular >= 1.0%` 取前 12 个常用强化，4 个选项全部来自常用池。
4. **正确答案**：常用池中 `performance` 最高且唯一最高者；干扰项需比正确答案低至少 `MIN_GAP = 8` 分；否则换稀有度 / 换英雄（最多尝试 8 位），全部失败返回 `503 QUIZ_GENERATION_FAILED`。
5. **防看穿**：`/api/quiz/next?mode=augment` 不含 `performance` / `popular` / `tier` / `correctId`；正确答案仅保存在后端内存（最近 16 题），由 `/api/quiz/answer?mode=augment` 判分；重复提交幂等，过期返回 `404 QUESTION_EXPIRED`。
6. **解析与统计**：解析说明正确强化的强度分、评级、分差与登场率，并注明 OP.GG 未公开原始胜率、以 `performance` 作为参考口径；统计口径为 `total / correct / streak / bestStreak / accuracy`。

## 出装知识问答规则（`server/item-quiz.cjs`）

1. 只使用该英雄 OP.GG 大乱斗装备统计 `single_items`；同一道题 4 个选项来自同一 `depth` 分组，优先 `depth=1`，其次 2、3、…。
2. 选项必须满足：`ids` 恰好为单件装备；胜率 = `win / play` 且 `0 <= win <= play`；样本量 `play >= 100`（不足时回退 `>= 50`）；装备元数据存在、金币 `>= 1500`、非鞋子 / 药水 / 饰品 / 合剂、名称不含 `靴/鞋/胫甲`；带 `availability.map_ids` 时必须包含大乱斗地图 12；出场率 `>= 3%` 且属于该英雄该 depth 出场率前 12 的常用池。
3. 正确答案 = 4 个选项中胜率最高者，随机选“答案锚点”，保证其余 3 件至少低 `2.5` 个百分点（`MIN_WIN_RATE_GAP = 0.025`）；选项随机打乱，同种子可复现。
4. 单英雄无数据或无法满足规则时换下一个英雄（最多尝试 10 位，失败英雄 5 分钟内跳过；英雄池足够大时优先避开最近出过的英雄）；支持 `excludeChampionIds` / `exclude` 排除本套已出英雄（全部排除时回退）。
5. 面板统计（答对 / 连对）仅保存在页面本地状态，不做持久化。

## 缓存与失败行为

- 请求带 `User-Agent`、`Origin: https://op.gg`、`Referer: https://op.gg/lol/champions`，超时与失败换英雄；同时请求同一资源会去重。
- 海克斯：`cache/opgg/meta-zh_CN.json`（TTL 24h）、`augments-{id}.json`（12h）、`tiers-aram_mayhem.json`（12h）、`summary-{id}.json`（6h）；`cache/icons/`；网络失败时回退过期缓存（`stale`），无缓存返回 `OPGG_UNAVAILABLE`。
- 出装：`cache/meta/items.json`、`champions.json`（TTL 24h）、`cache/aram/{id}.json`（6h）、`cache/images/`；网络失败回退过期缓存（`meta.stale = true`），无缓存返回友好错误。
- 图标统一由宿主本地资源协议提供（`plugin://lol-assets/augments|items|champions/...`），插件前端与后端不再运行时联网下载图片；`/api/icon`、`/api/image` 仅兼容读取本地缓存并校验白名单地址。

## 加载速度优化

- **后台预生成下一题**：两套问答各自在返回题目后后台预生成下一题并保持最多 2 道待发题目队列；自动切题或点「再来一套」时直接出队，带排除列表时会跳过预取队列里已排除的英雄。
- **候选英雄并发拉取**：出题换英雄时按候选顺序分批并发请求（每批最多 4 位），仍按原顺序取第一个可行英雄，出题规则与随机性不变。
- **缓存复用与并发清理保护**：缓存命中不发网络请求；`clearCache` 重置两套预生成队列并递增缓存代际，避免在途请求回写旧缓存。

## 界面

- **海克斯卡片**：头部英雄头像 + 称号 + 提示「选该英雄胜率最高的海克斯」+ 稀有度标签（保留原版三色与官方等级图标）；4 行竖排圆角描边选项，作答前每行只有海克斯图标 + 名称；作答后每行追加一行紧凑统计（如「选用 12.3% · 强度 4.2 · S级」，字段缺失时省略对应项），正确项标「推荐」、答错所选项标「已选」；右上角英雄数据面板按钮。
- **出装卡片**：头部英雄头像 + 称号 + 「出装」标签 + 提示「选该英雄胜率最高的装备」；4 行竖排圆角描边选项，作答前每行只有装备图标 + 名称；作答后每行追加一行紧凑统计（如「胜率 53.2% · 选用 8.4%」，字段缺失时省略对应项），正确项标「推荐」、答错所选项标「已选」；右上角英雄数据面板按钮。
- **每套 10 题流程**：两张卡片一致。选项行不显示 A/B/C/D 标记与描述；作答前只有图标 + 名称，作答后显示每项统计与「回答正确 / 答错了」：答对约 1 秒后自动进入下一道，答错不自动跳题，需点击底部「下一题」按钮（第 10 题为「查看结果」）或按 Enter / Space 才进入下一题 / 总结；第 10 题后显示本套总结（答对 x/10、正确率、最高连对、累计答对/总数）与「再来一套」按钮；底部平时显示「第 x/10 题」与右下角「切换题库」按钮（点击向上展开题库列表，从多个题库中选一个，当前项高亮，无刷新切换），不显示连对 / 本套正确数，也不提供常驻的手动换题 / 下一题按钮；题库在 `ui/panel.js` 的 `BANKS` 注册表里集中声明（当前为海克斯问答、出装问答，后续加新题库只需加一项并实现对应渲染函数），每张卡片选中的题库按宿主 slot 持久化在 `<data>/card-modes.json`，重启后仍保持。
- **英雄数据面板**：左侧搜索与英雄列表，右侧展示原始大乱斗胜率（登场率、场次、等级、排名）与对应排行（海克斯强化强度排行 / 装备胜率排行）；两张面板共用同一套样式与交互逻辑。
- 全部图标为内联 SVG、本地资源或本地 127.0.0.1 代理图片，无外部字体 / CDN；所有服务端文本使用 `textContent` 渲染，杜绝 XSS。

## 测试

```bash
node --check plugins/aram-quiz/main.cjs
node --check plugins/aram-quiz/server/app.cjs
node --check plugins/aram-quiz/ui/panel.js
node --check plugins/aram-quiz/ui/hero-data.js
node --test plugins/aram-quiz/tests/*.test.cjs
node plugins/aram-quiz/scripts/test-backend.cjs
```

真实联网验证（可选，需要能访问 OP.GG）：

```bash
node plugins/aram-quiz/scripts/test-live.cjs
node plugins/aram-quiz/scripts/live-probe.cjs 3
```

## 已知限制与说明

- **OP.GG 无强化原始胜率**：海克斯问答以 `performance`（OP.GG 强度分）作为综合表现参考，并在界面与解析中明确说明。
- **数据时效与可用性**：依赖 OP.GG 公开接口，字段 / 限流 / 改版可能变化；已做缓存与过期回退，但首次无网络时无法出题（界面给出可读错误与重试）。
- **题目缓存**：题目与答案只保存在后端进程内存，后端重启后旧题目失效（界面提示换题）。
- **卡片外观**：固定深色底板 `#1e222a`、圆角描边选项行与主程序字体 / 字号 / 圆角令牌保持一致；作答前选项只保留图标与名称，作答后才显示每项统计小字（224 宽下超长省略，不溢出）。
