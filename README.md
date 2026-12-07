# 小红书 Android CLI

需要 Node.js 24+、`agent-device`、ADB，以及已登录小红书的 Android 手机。手机需授权 USB 调试，并让小红书界面可交互。默认连接已验证的设备序列号 `5811d7f7`。可以通过 `XHS_SERIAL`、`XHS_AGENT_DEVICE`、`XHS_STATE_DIR` 指定设备、命令和状态目录。

涉及手机的命令会先通过 ADB 检查屏幕状态。手机息屏时，CLI 会先唤醒并确认手机已醒，再打开小红书或读取现有会话的界面。

自动评论使用 GPT-6.1 Sol，需要已登录的 Codex CLI。默认从 PATH 查找 `codex`，也可用 `XHS_CODEX_BIN` 指定可执行文件的绝对路径。macOS 上，生成器会读取系统的 HTTPS 代理，也支持通过 `HTTPS_PROXY` 显式指定。

```sh
node cli.mjs search 兔子 鸭子 --min-likes 101 --limit 5
node cli.mjs search --home --limit 10
node cli.mjs like ID1 ID2 ID3
node cli.mjs comment <id>
node cli.mjs comment <id> --text '礼物全退，兔总只接受书面道歉'
node cli.mjs publish
node cli.mjs status
npm test
```

`search` 返回可传给 `like` 和 `comment` 的 ID。ID 由帖子标题和作者生成。推荐流变化后可能要重新搜索。两个互动命令会执行操作。手动和定时的自动评论都把标题和可读正文交给 `codex exec`，实时写一句有梗的短评。CLI 核对评论引用的正文片段和当天的重复记录。内容不足、求助类、生成超时或输出校验失败时会跳过。评论须为一行且少于 20 字，含标点和表情。使用 `--text` 时直接校验并发送指定评论。`publish` 只预览当前最老的草稿，`publish --apply` 发布并占用当日的发布名额。

多个搜索词会逐个搜索，`--limit` 按词计算。JSON 结果中的 `source` 标明关键词，进度和每个词的结果数写入标准错误。
搜索后保留手机上的结果页。紧接着运行同一结果页的 `comment` 或 `like` 时，CLI 直接在这页找帖子。

手动和定时点赞都先进入帖子详情，停留至少 15 秒，再重新核对帖子和点赞按钮。确认仍是同一帖子且尚未点赞时才点击。批量点赞在两篇之间返回列表，处理完后到「我 → 赞过」下拉刷新，用标题和作者核对目标帖子。输出的 `confirmed` 是个人主页上已核对的条数，之前已点赞的帖子会标为 `already-liked`。未核实的点击保留为 `pending`，不会再次点击。

## 北京时间

| 时间 | 操作 |
| --- | --- |
| 12:00 | 搜兔子、鸭子。筛选超过 100 赞的帖子，先各点赞 5 篇，再各评论另外 5 篇。某一类不足时按实际完成数记录。 |
| 18:00 | 首页先点赞 10 篇，再评论另外 10 篇。兔鸭优先，猫帖全天最多 2 篇。 |
| 18:10 | 比较草稿箱时间，发最老的一条。错过多天时，只处理最近到期的一次。 |

设备任务串行。18:00 任务在发布前让出手机，发布后从 SQLite 中记录的阶段继续。互动有 10 分钟启动窗口，已开始的任务在当轮一小时内续跑。候选不足时记录实际数。视频底栏的爱心没有「点赞」标签时，CLI 会根据播放器、收藏和评论控件识别爱心，并读取图标的选中状态。

填完评论后，CLI 等界面连续稳定 1.8 秒，再读取当前的发送按钮。工具明确返回未点击时，重新等待并定位按钮。点击结果不明时先核验，仍无法确认则保留为 `pending`。

每次核验前，CLI 到「我 → 评论」顶部下拉刷新，同时匹配评论文字和对应笔记后才标为 `done`。发送后若两次刷新仍找不到，或刷新失败，保留为 `pending`。再次执行同一条评论命令只刷新并复查历史。待确认记录计入发出次数上限。

发布结果不明时，保留手机界面并暂停发布。核实该条草稿的结果后运行 `node cli.mjs resolve-publish published` 或 `node cli.mjs resolve-publish not-published`。

## 启用 macOS 定时任务

从项目目录运行以下命令。加载后会每 30 秒检查一次，包含 Mac 唤醒和手机重连后的发布补跑。

```sh
mkdir -p ~/Library/LaunchAgents
XHS_CODEX_BIN="$(command -v codex)" node cli.mjs schedule-plist > ~/Library/LaunchAgents/local.xhs-agent.plist
plutil -lint ~/Library/LaunchAgents/local.xhs-agent.plist
launchctl bootstrap "gui/$UID" ~/Library/LaunchAgents/local.xhs-agent.plist
```

`node cli.mjs status` 查看 SQLite 中的任务和操作状态。定时日志在 `.xhs/schedule.log` 和 `.xhs/schedule.err.log`。停用时运行 `launchctl bootout "gui/$UID/local.xhs-agent"`。
