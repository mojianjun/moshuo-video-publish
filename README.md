# moshuo-video-publish

> 莫说科技视频多平台发布技能：一条命令，把同一条本地视频依次发布到 **抖音、微信视频号、B 站**。

**English** — A cross-harness Agent Skill that publishes one local video to Douyin, WeChat Channels and Bilibili in a single run: platform-aware titles/tags, mandatory "AI-generated" labels, vertical/horizontal variant selection, a SHA-based dedup ledger, risk-control fuses and post-publish verification. Works in any agent harness (DSH, Claude Code, Codex…): it is plain shell + Node, no host-specific tools.

## 能做什么

- **一键三平台**：`publish --video 成片.mp4` 依次发抖音 → 视频号 → B 站，单平台失败不影响其他平台，按平台汇总状态、作品 ID 与截图。
- **按平台口径自动适配**：抖音标题 ≤30 字智能截断、话题写进简介、自主声明「内容由AI生成」；视频号短标题 7~15 字、视频标注「含AI生成内容」；B 站标题 ≤80 字、独立标签、创作声明。竖版发抖音/视频号，横版发 B 站。
- **自动发现成片资产**：与 `explainer-video-v2` / `moshuo-video` 产出一致——`<名>.mp4`、`<名>-vertical.mp4`、两种封面、`<名>.publish.txt`（标题/话题/简介）。
- **三层防重**：按视频 SHA-256 的本地账本（已发/草稿跳过，`uncertain` 锁定不重发）+ 上传前云端查重 + 发布后回查确认。
- **风控保护**：随机停顿、鼠标多段轨迹、逐字键入；某平台当天出现验证码/投稿上限/登录失效即熔断；每日发布上限；平台间隔随机 60~180 秒。
- **批量**：`--manifest batch.json`；**干跑**：`--dry-run` 真实上传填表截图但不点发布。

## 快速开始

依赖：Node ≥ 18、本机 Chrome/Edge、`playwright-core`（技能目录 `npm install playwright-core`，或设 `PLAYWRIGHT_CORE_PATH`）。

```bash
git clone https://github.com/mojianjjun/moshuo-video-publish.git
cd moshuo-video-publish && npm install playwright-core
cp config.example.json config.json      # 按需修改；所有路径支持 ~ 与 ${ENV}

node cli.js login --platform all        # 首次：抖音 App / 微信 / 哔哩哔哩 App 分别扫码，登录态持久化
node cli.js check --json                # 确认三个平台 loggedIn: true
node cli.js plan  --video 成片.mp4 --json          # 预览三平台各自的标题/话题/视频版本
node cli.js publish --video 成片.mp4 --dry-run --json   # 干跑：填好表单与截图，不点发布
node cli.js publish --video 成片.mp4 --json        # 正式发布
```

在 Agent 技能目录里使用时，把整个目录放进技能目录（如 `~/.dsh/skills/moshuo-video-publish` 或 `~/.claude/skills/moshuo-video-publish`），说"发视频""发抖音/视频号/B站""多平台分发"即可触发。

## 各平台口径

| | 抖音 | 视频号 | B 站 |
|---|---|---|---|
| 视频 / 封面 | 竖版 + 3:4 / 4:3 | 竖版 + 3:4 / 4:3 | 横版 + 16:9 / 4:3 |
| 标题 | ≤30 字，标点处截断，完整标题补进简介 | 描述首行 ≤30 字；另生成 7~15 字短标题 | ≤80 字 |
| 话题 | ≤5，写进简介 | ≤10，写进描述 | ≤10，独立字段；清掉画面误推荐的影视娱乐类自动标签 |
| 合规声明 | 自主声明「内容由AI生成」 | 视频标注「含AI生成内容」 | 创作声明「含AI生成内容」 |
| 发布后确认 | 拦截 create 接口取 item_id + 作品管理页回查 | 离开发表页 + 作品管理页弱回查 | 拦截 add 接口取 aid/bvid + 稿件管理回查 |

声明设置失败即中止发布（`DECLARATION_FAILED`）。退出码：`0` 全部成功｜`3` 部分成功｜`1` 失败｜`10` 需登录｜`11` 已有发布进程｜`12` 有 uncertain 待核验。完整说明见 [SKILL.md](SKILL.md)。

## 风险声明

本工具通过浏览器自动化操作各平台创作者中心的网页端，属于平台用户协议未授权的第三方自动化方式。平台的风控反应是分级的：验证码 → 限流 /「操作频繁」→ 作废登录态、限制投稿 → 情节严重时限制账号。使用时请控制频率、固定运行环境、遵守各平台规则与内容合规要求（医疗健康类内容需相应资质；AI 生成内容必须标识），账号风险由使用者自行承担。

## License

MIT © mojianjjun
