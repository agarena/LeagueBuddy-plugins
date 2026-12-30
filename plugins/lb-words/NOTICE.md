# 数据来源、开源许可与致谢

本插件代码采用 MIT 许可证（见同目录 LICENSE）。内置词库与例句来自以下开源/开放数据项目：

## 1. 词表、中文释义与词形变化：ECDICT（MIT）
- 来源：https://github.com/skywind3000/ECDICT
- 用途：四级（cet4 标签，3,843 词）、六级（cet6 标签，5,400 词）、考研（ky 标签，4,796 词）词书归属（一个词可同时属于多本书，卡片上以多个词书徽章并列展示）、中文释义与词形变化表（exchange）。词书内单词按 BNC/COCA 词频由高到低排序。
- 许可证：MIT License（Copyright (c) 2025 Linwei），许可证原文见 LICENSES/MIT-ECDICT.txt。
- 说明：三本词表共去重后内置 6,147 个词条，全部随插件打包分发，用户无需联网下载词表。

## 2. 英美 IPA 音标：ipa-dict（MIT）
- 来源：https://github.com/open-dict-data/ipa-dict
- 用途：美式（en_US）与英式（en_UK）IPA 音标；个别 ipa-dict 未收录的词目回退使用 ECDICT 的 phonetic 字段。
- 许可证：MIT License（Copyright (c) 2016 dohliam），许可证原文见 LICENSES/MIT-ipa-dict.txt。

## 3. 英文例句与中文翻译：Tatoeba 人工贡献语料（CC BY 2.0 FR）
- 来源：https://tatoeba.org （官方数据导出 sentences_detailed 与 cmn-eng links）
- 许可证：Creative Commons Attribution 2.0 France (CC BY 2.0 FR)，https://creativecommons.org/licenses/by/2.0/fr/
- 使用方式：
  - 本插件只选用 Tatoeba 人工贡献的英文原句与其中文翻译配对，不使用 AI 生成例句；约 4,655 个词条配有 Tatoeba 例句，未匹配到合适人工例句的词条展示词典完整释义与词形变化，不虚构例句。
  - 英文原句与中文译文均按导出原文收录（未改写原文）。界面例句标题处标注原句编号（如「例句 #18609」），鼠标悬停例句框可查看英文原句作者与中文翻译作者；词条的 src 字段也保存了 enId（src.id）、英文作者（src.author）与翻译作者（src.zhAuthor）。原句与译文链接格式为 https://tatoeba.org/sentences/show/<编号> 。
  - 中文词义与例句的对应：部分词条有多个义项时，程序按候选例句译文与释义的关键词重合度挑选与该例句较匹配的那一行释义作为当题核心词义，完整多行词义保存在 glossAll 字段并可通过鼠标悬停查看。

## 4. 单词发音：有道词典发音接口
- 来源：https://dict.youdao.com/dictvoice
- 说明：优先使用词典单词真人发音（type=1 英音 / type=2 美音），由后端下载缓存在本机插件缓存目录后通过 127.0.0.1 本地 HTTP 提供给沙箱 iframe 播放；发音文件不打包进插件，也不随插件分发。发音版权与相关权利归原权利方所有。若下载失败，小卡端仅在单词上回退系统语音并给出提示。

## 5. 学习算法与交互思路参考
- 轻量背单词交互（四选一、Leitner/间隔复习阶梯 1→2→4→7→15→30 天、收藏与错题练习）设计时参考了开源项目 Vocab4U（https://github.com/lovehin/vocab4u_online ，MIT 许可证）的交互思路，未复制其词库、例句代码或前端样式。
