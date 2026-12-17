---
name: moshuo-video-publish
description: 莫说科技视频多平台发布。把一条本地视频（或批量清单）同时发布到抖音、微信视频号、B站：按各平台口径自动适配标题/话题/简介与竖横版，勾选「内容由AI生成」等合规声明，按视频 SHA 防重并在发布后回查确认、留存截图。当用户说"发视频""发布视频""发抖音""发视频号""发B站""发哔哩哔哩""多平台分发""一键发三平台""把这条/这个成片发出去"，或给出 MP4 成片路径要求发布时使用。首次使用需各平台扫码登录。
---

# moshuo-video-publish 视频多平台发布

一条命令把同一条视频依次发到 **抖音 → 视频号 → B 站**。单平台失败不影响其他平台，结束时按平台汇总并给出退出码。定时编排不归本技能管（交给各环境的定时任务）。

```bash
SKILL_DIR=~/.dsh/skills/moshuo-video-publish
node $SKILL_DIR/cli.js <命令> [...参数]
```

## 前置条件

- Node ≥ 18、本机 Chrome/Edge。
- `playwright-core`：技能目录执行 `npm install playwright-core`，或设环境变量 `PLAYWRIGHT_CORE_PATH` 指向已安装目录（DSH 环境会自动复用 visual-explainer 已装版本）。
- **首次必须扫码登录**：`node cli.js login --platform all`（依次弹出 Chrome 窗口，分别用抖音 App / 微信 / 哔哩哔哩 App 扫码；登录态保存在各平台独立 Chrome Profile，之后免登录）。
- 发布前先确认：`node cli.js check --json`，三个平台都要 `loggedIn: true`。

## 工作流

1. **预览**（不开浏览器，看各平台将用的标题/短标题/话题/视频变体/封面）：

   ```bash
   node cli.js plan --video <成片.mp4> [--title T] [--tags a,b] [--desc D] [--platforms douyin,channels,bili] --json
   ```

   有 `warnings`（缺竖版/横版/封面）时先告知用户再继续。

2. **干跑**（真实上传 + 填表 + 设声明/封面 + 截图，**不点发布、不写账本**）。首次对某类成片使用、或平台页面疑似改版时先跑：

   ```bash
   node cli.js publish --video <成片.mp4> --dry-run --json
   ```

   必须打开 `screenshot` 核对：标题、话题、合规声明、封面是否填对。

3. **正式发布**：

   ```bash
   node cli.js publish --video <成片.mp4> [--platforms douyin,channels,bili] [--collection 合集名] [--footer 简介页脚] [--key 账本键] --json
   ```

   - `--draft`：三平台都只存草稿箱；`--platforms` 省略即三平台全发。
   - 结果按平台逐条汇报：`status`、`itemId`、`url`、`screenshot`、`message`。不要只报"成功"，要报每个平台的状态与 ID。

4. **批量**：

   ```bash
   node cli.js publish --manifest batch.json --json
   ```

   清单格式（`video` 相对路径按清单文件所在目录解析）：

   ```json
   {
     "defaults": { "platforms": "douyin,channels,bili", "collection": "黄帝内经" },
     "videos": [
       { "video": "E:/成片/001.mp4", "key": "huangdi-001", "title": "可选，覆盖发布单", "tags": "可选", "description": "可选", "platforms": "可选，覆盖 defaults" }
     ]
   }
   ```

5. **查看账本 / 排查**：`node cli.js status --json`；`node cli.js list-remote --platform bili`（拉平台作品列表核对是否已发）。

## 成片资产约定

传 `--video <stem>.mp4` 或 `<stem>-vertical.mp4` 后，在同目录自动发现（与 explainer-video-v2 / moshuo-video 产出一致）：

| 用途 | 文件 |
|---|---|
| 横版成片（B 站） | `<stem>.mp4` |
| 竖版成片（抖音 / 视频号） | `<stem>-vertical.mp4` |
| 横封面 | `<stem>-cover.png` |
| 竖封面 | `<stem>-vertical-cover.png` |
| 发布单 | `<stem>.publish.txt`（`标题：` / `话题：#a #b` / `简介：`） |

标题/话题/简介取值优先级：**命令行参数 > `.publish.txt` > 文件名**。可用 `--vertical/--horizontal/--cover/--portrait-cover/--landscape-cover/--publish-txt` 显式指定。

## 各平台口径（自动处理，无需手工干预）

| | 抖音 | 视频号 | B 站 |
|---|---|---|---|
| 视频 | 竖版 + 竖封面 3:4 + 横封面 4:3 | 竖版 + 3:4/4:3 封面 | 横版 + 16:9/4:3 封面 |
| 标题 | ≤30 字，标点处智能截断，完整标题补进简介 | 描述首行 ≤30 字；另生成 7~15 字「短标题」 | ≤80 字 |
| 话题 | ≤5，写进简介 `#话题` | ≤10，`#话题` | ≤10，独立标签字段；清掉画面误推荐的影视娱乐类自动标签 |
| 合规声明 | 自主声明「内容由AI生成」 | 视频标注「含AI生成内容」 | 创作声明「含AI生成内容」 |
| 发布后确认 | 拦截 create 接口取 item_id + 作品管理页回查 | 离开发表页 + 作品管理页弱回查 | 拦截 add 接口取 aid/bvid + 稿件管理回查 |

声明设置失败即中止（`DECLARATION_FAILED`）。以下三项一律禁止：把 `requireDeclaration` 设为 `false`；使用 `--skip-remote-dedup`；在 `uncertain` 记录未经 `list-remote` 或平台后台核实前使用 `--force` / `--retry-uncertain`。

## 防重账本与退出码

- 账本 `~/.moshuo-video-publish/state.json`，按视频 SHA-256 前 16 位（或 `--key`）记各平台状态：`published` / `draft` 重跑跳过；`uncertain` 锁定不重发；`failed` 重跑自动重试。`--force` 强制重发，`--retry-uncertain` 仅解锁 uncertain。
- 退出码：`0` 全部成功｜`3` 部分成功｜`1` 失败｜`10` 需登录｜`11` 已有发布进程在跑｜`12` 有 uncertain 待核验。

| 状态 | 处理 |
|---|---|
| `NEED_LOGIN` | 跑 `login --platform <id>` 重新扫码，不要伪造成功 |
| `UNCERTAIN` / `BLOCKED_UNCERTAIN` | 用 `list-remote` 或平台后台核实；确认未发才 `--retry-uncertain` |
| `DECLARATION_FAILED` / `COLLECTION_FAILED` | 看截图排查页面是否改版，修选择器后重跑 |
| `DAILY_LIMIT_REACHED`（B 站） | 当日不再投，次日再发 |
| `REALTIME_VERIFY_TIMEOUT`（视频号） | 需管理员微信完成实名验证后重试 |
| `VIDEO_UPLOAD_TIMEOUT` / `VIDEO_UPLOAD_FAILED` | 检查网络与文件大小后重跑 |

截图与留证在 `~/.moshuo-video-publish/artifacts/<平台>/`。

## 风控保护（自动生效）

- **拟人节奏**：各步骤间随机停顿、鼠标从附近起点多段轨迹滑向目标、标题逐字键入，不形成固定节拍。
- **熔断**：某平台当天出现 `NEED_SMS_VERIFY` / `DAILY_LIMIT_REACHED` / `UNCERTAIN` / `REALTIME_VERIFY_TIMEOUT` / `NEED_LOGIN` 任一，或当天尝试次数达 `maxAttemptsPerDay`（默认 4），当天不再尝试该平台，返回 `SKIPPED_FUSE`。
- **每日上限**：`dailyLimit`（默认 抖音 5 / 视频号 3 / B 站 5），达到后返回 `SKIPPED_DAILY_LIMIT`。只统计本技能自己的账本，系列上传器的发布不计入。
- **平台间隔**：默认随机 60~180 秒（`--interval a-b` 或配置 `platformIntervalSeconds`）。
- `--ignore-fuse`、`--daily-limit` 仅在人工到平台后台核实账号状态正常后使用。

## 使用上的账号安全

- 三平台分时段发同一条内容（如抖音上午、视频号中午、B 站晚上），用 `--platforms` 分开调用；同一分钟三平台同时出现同一视频不利于原创判定，也更像机器。
- 视频号对高频最敏感：2026-12-17 实测 18 分钟内对同一账号两次上传同一视频后登录态被服务端作废，需重新扫码。出现 `NEED_LOGIN` 当天不再重试该平台，次日再 `login`。
- 新号前两周按每日下限发（视频号每天 1~2 条），稳定后再提量。
- 固定本机、固定网络、固定 Profile 运行；不切代理，不用云服务器 IP，不频繁重新扫码。
- 内容合规优先于一切自动化规避：医疗健康类内容，未认证账号不得涉及疾病诊断、治疗、用药；三平台简介统一加免责页脚（`--footer`）；AI 标识必选。

## 注意事项

- 本机系列上传器（`douyin-uploader` / `bili-uploader`）与本技能**共用同一 Chrome Profile**：避开抖音 06:00/12:00/18:00、B 站 05:00/17:00 的定时场次运行，否则 Profile 被占用会启动失败。
- 默认有头模式（降低风控）。运行期间不要操作弹出的 Chrome 窗口。
- 平台间隔 30 秒、批量视频间隔 20 秒（`--interval` / `--video-interval` 可调）。
- 配置：技能目录 `config.json`（模板见 `config.example.json`），路径支持 `~` 与 `${ENV}`；可用 `--config` 或 `MOSHUO_VIDEO_PUBLISH_CONFIG` 指定。
- 视频号页面改版较频繁：干跑截图显示表单未填时，先 `list-remote --platform channels` 看页面结构，再更新 `lib/platforms/channels.js` 的选择器。
- 改动代码后运行 `npm test`（纯函数与账本决策，不开浏览器）。
